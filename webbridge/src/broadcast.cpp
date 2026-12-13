// SPDX-License-Identifier: LicenseRef-AGPL-3.0-only-OpenSSL

#include "broadcast.hpp"
#include "log.hpp"
#include "nalparse.hpp"

#include <opus/opus.h>

#include <random>
#include <stdexcept>

static constexpr auto kGatherTimeout = std::chrono::seconds(3);

static constexpr uint8_t kVideoPayloadType = 96;
static constexpr uint8_t kAudioPayloadType = 111;

// A keyframe is many times the size of the other frames. Spread out, it does
// not push the player's own packets aside. The interval is long because Windows
// wakes up late; twice as late, this still carries 20 Mbit/s.
static constexpr double kPaceBitsPerSecond = 40e6;
static constexpr auto kPaceInterval = std::chrono::milliseconds(10);
static constexpr size_t kMaxPacedPackets = 2000;

Broadcast::Broadcast(std::function<void()> need_keyframe_)
	: need_keyframe(std::move(need_keyframe_))
{
	sender_thread = std::thread([this] { sender_loop(); });
}

Broadcast::~Broadcast()
{
	close();
}

Broadcast::Offer Broadcast::offer()
{
	std::shared_ptr<rtc::PeerConnection> pc_local;
	{
		std::lock_guard<std::mutex> lock(pc_mutex);
		if(closed || pc)
			throw std::logic_error("closed, or offered before");

		// No ICE servers: Cloudflare can be reached from everywhere, and it
		// learns where this machine is from the packets it gets.
		rtc::Configuration cfg;
		cfg.disableAutoNegotiation = true;
		pc = pc_local = std::make_shared<rtc::PeerConnection>(cfg);

		pc->onGatheringStateChange([state = state](rtc::PeerConnection::GatheringState gathering) {
			if(gathering != rtc::PeerConnection::GatheringState::Complete)
				return;
			{
				std::lock_guard<std::mutex> lock(state->mutex);
				state->gathered = true;
			}
			state->cv.notify_all();
		});
		pc->onStateChange([state = state](rtc::PeerConnection::State now) {
			CHIAKI_LOGI(bridge_log(), "webbridge: watching: pc state %d", (int)now);
			{
				std::lock_guard<std::mutex> lock(state->mutex);
				if(now == rtc::PeerConnection::State::Failed || now == rtc::PeerConnection::State::Closed)
					state->ended = true;
				state->connected = now == rtc::PeerConnection::State::Connected && !state->ended;
			}
			state->cv.notify_all();
		});

		std::random_device rd;
		{
			const uint32_t ssrc = rd();
			rtc::Description::Video video("video", rtc::Description::Direction::SendOnly);
			video.addH264Codec(kVideoPayloadType);
			video.addSSRC(ssrc, "chiaki", "chiaki", "chiaki-video");
			video_track = pc->addTrack(video);
			auto config = std::make_shared<rtc::RtpPacketizationConfig>(ssrc, "chiaki", kVideoPayloadType,
					rtc::H264RtpPacketizer::ClockRate);
			auto packetizer = std::make_shared<rtc::H264RtpPacketizer>(rtc::NalUnit::Separator::StartSequence, config);
			packetizer->addToChain(std::make_shared<rtc::RtcpSrReporter>(config));
			packetizer->addToChain(std::make_shared<rtc::RtcpNackResponder>());
			packetizer->addToChain(std::make_shared<rtc::PacingHandler>(kPaceBitsPerSecond, kPaceInterval, kMaxPacedPackets));
			packetizer->addToChain(std::make_shared<rtc::PliHandler>([state = state] { state->keyframe_wanted = true; }));
			video_track->setMediaHandler(packetizer);
		}
		{
			const uint32_t ssrc = rd();
			rtc::Description::Audio audio("audio", rtc::Description::Direction::SendOnly);
			audio.addOpusCodec(kAudioPayloadType, "minptime=10;useinbandfec=1;stereo=1;sprop-stereo=1");
			audio.addSSRC(ssrc, "chiaki", "chiaki", "chiaki-audio");
			audio_track = pc->addTrack(audio);
			audio_rtp_config = std::make_shared<rtc::RtpPacketizationConfig>(ssrc, "chiaki", kAudioPayloadType,
					rtc::OpusRtpPacketizer::DefaultClockRate);
			auto packetizer = std::make_shared<rtc::OpusRtpPacketizer>(audio_rtp_config);
			packetizer->addToChain(std::make_shared<rtc::RtcpSrReporter>(audio_rtp_config));
			audio_track->setMediaHandler(packetizer);
		}
		pc->setLocalDescription();
	}
	{
		std::unique_lock<std::mutex> lock(state->mutex);
		state->cv.wait_for(lock, kGatherTimeout, [this] { return state->gathered || state->ended; });
		if(!state->gathered || state->ended)
			throw std::runtime_error("no complete offer");
	}
	const auto desc = pc_local->localDescription();
	if(!desc)
		throw std::runtime_error("no offer");
	return {std::string(*desc), video_track->mid(), audio_track->mid()};
}

bool Broadcast::answer(const std::string &sdp)
{
	{
		std::lock_guard<std::mutex> lock(pc_mutex);
		if(closed || !pc)
			throw std::logic_error("nothing was offered");
		pc->setRemoteDescription(rtc::Description(sdp, "answer"));
	}
	{
		std::unique_lock<std::mutex> lock(state->mutex);
		state->cv.wait_for(lock, kConnectTimeout, [this] { return state->connected || state->ended; });
		if(state->connected)
			return true;
	}
	close();
	return false;
}

void Broadcast::close()
{
	std::shared_ptr<rtc::PeerConnection> pc_local;
	{
		std::lock_guard<std::mutex> lock(pc_mutex);
		closed = true;
		pc_local = pc;
	}
	{
		std::lock_guard<std::mutex> lock(state->mutex);
		state->ended = true;
		state->connected = false;
	}
	state->cv.notify_all();
	{
		std::lock_guard<std::mutex> lock(queue_mutex);
		stopping = true;
		queue.clear();
	}
	queue_cv.notify_all();
	{
		std::lock_guard<std::mutex> lock(join_mutex);
		if(sender_thread.joinable())
			sender_thread.join();
	}
	if(pc_local)
		pc_local->close();
}

void Broadcast::send_video(const uint8_t *data, size_t size)
{
	push(data, size, true);
}

void Broadcast::send_audio(const uint8_t *data, size_t size)
{
	push(data, size, false);
}

// The source's media threads: the player's next frame waits for this.
void Broadcast::push(const uint8_t *data, size_t size, bool video)
{
	if(!state->connected)
		return;
	Frame frame{{data, data + size}, video, Clock::now()};
	{
		std::lock_guard<std::mutex> lock(queue_mutex);
		if(stopping)
			return;
		if(queue.size() >= kMaxQueuedFrames)
		{
			queue.clear();
			overrun = true;
		}
		queue.push_back(std::move(frame));
	}
	queue_cv.notify_one();
}

void Broadcast::sender_loop()
{
	for(;;)
	{
		Frame frame;
		{
			std::unique_lock<std::mutex> lock(queue_mutex);
			queue_cv.wait(lock, [this] { return stopping || !queue.empty(); });
			if(stopping)
				return;
			frame = std::move(queue.front());
			queue.pop_front();
			if(overrun)
			{
				overrun = false;
				started = false;
				state->keyframe_wanted = true;
			}
		}
		try
		{
			send(frame);
		}
		catch(const std::exception &e)
		{
			CHIAKI_LOGW(bridge_log(), "webbridge: watching: send failed: %s", e.what());
		}
	}
}

void Broadcast::send(const Frame &frame)
{
	if(!(frame.video ? video_track : audio_track)->isOpen()) // connected comes a moment earlier
		return;
	const uint8_t *data = frame.data.data();
	const size_t size = frame.data.size();
	if(!frame.video)
	{
		const int samples = opus_packet_get_nb_samples(data, (opus_int32)size, rtc::OpusRtpPacketizer::DefaultClockRate);
		if(!started || samples <= 0)
			return;
		audio_track->send(reinterpret_cast<const std::byte *>(data), size);
		audio_rtp_config->timestamp += samples;
		return;
	}
	if(scan_annexb(data, size, false).keyframe)
	{
		if(!started)
			foreach_nal(data, size, false, [&](uint8_t type, size_t, size_t nal) {
				if(type == 7 && nal + 3 < size)
					CHIAKI_LOGI(bridge_log(), "webbridge: watching: the picture starts, H.264 profile %02x%02x%02x",
							data[nal + 1], data[nal + 2], data[nal + 3]);
			});
		started = true;
		state->keyframe_wanted = false;
	}
	else if(state->keyframe_wanted)
		need_keyframe();
	if(started)
		video_track->sendFrame(reinterpret_cast<const std::byte *>(data), size,
				rtc::FrameInfo(std::chrono::duration<double>(frame.at - created)));
}
