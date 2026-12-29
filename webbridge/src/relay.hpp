// SPDX-License-Identifier: LicenseRef-AGPL-3.0-only-OpenSSL

#pragma once

#include "transport.hpp"

#include <nlohmann/json.hpp>
#include <rtc/rtc.hpp>

#include <atomic>
#include <condition_variable>
#include <cstdint>
#include <deque>
#include <memory>
#include <mutex>
#include <string>
#include <thread>
#include <vector>

// A function of the loaded libdatachannel that is not in its headers, because
// only one built with our patches has it. Null: it has not.
void *library_function(const char *name);

// From now on every connection may send this much of a game of `kbps` at once,
// whatever got lost before. Call before the first one of the game is made.
void relay_set_least_window(unsigned kbps);

// One WebRTC peer: audio as a native RTP Opus track, video as fragmented
// Annex-B access units on a partially-reliable DataChannel, input as JSON on
// a reliable DataChannel, controller states on one that waits for nothing.
// Layout and rationale follow moonlight-web (see webbridge/PROTOCOL.md).
class Relay : public Transport
{
public:
	// ice_servers: optional STUN/TURN entries (e.g. Cloudflare TURN creds
	// minted per session); only stun: and turn:...?transport=udp URLs are
	// used (libjuice has no TURN over TCP/TLS). Empty = default STUN.
	// direct: this player may reach this machine without the relay, and then
	// learns its address, even with CHIAKI_FORCE_RELAY=1.
	Relay(Callbacks cbs, std::vector<IceServerEntry> ice_servers = {}, bool direct = false);
	~Relay() override;

	// Creates the PeerConnection; the SDP offer is emitted via signal_out.
	void setup() override;
	void handle_signal(const nlohmann::json &msg) override; // answer / candidate
	void close() override;

	void set_audio_params(unsigned rate, unsigned channels, unsigned samples_per_frame) override;
	void send_video(const uint8_t *data, size_t size, bool keyframe) override;
	void send_audio(const uint8_t *data, size_t size) override;
	void send_input_json(const std::string &s) override;

private:
	static constexpr size_t kFragHeaderSize = 17;
	static constexpr size_t kMaxPayloadSize = 16000;
	static constexpr size_t kMaxQueuedFrames = 60;
	// shortcut: made for 10 Mbit/s, to be raised when a keyframe gets bigger
	// than this and the library's send buffer together (768 KB).
	static constexpr size_t kMaxBuffered = 256 * 1024;

	struct Job
	{
		std::vector<uint8_t> data;
		bool keyframe;
		uint32_t frame_id;
		uint32_t backend_ts;
	};

	void setup_pc();
	void close_pc();
	void sender_loop();
	void send_job(const Job &job);

	Callbacks cbs;
	std::vector<IceServerEntry> ice_servers;
	const bool direct;

	std::shared_ptr<rtc::PeerConnection> pc;
	std::shared_ptr<rtc::Track> audio_track;
	std::shared_ptr<rtc::RtpPacketizationConfig> audio_rtp_config;
	std::shared_ptr<rtc::DataChannel> video_dc;
	std::shared_ptr<rtc::DataChannel> input_dc;
	std::shared_ptr<rtc::DataChannel> mic_dc;
	std::shared_ptr<rtc::DataChannel> pad_dc;

	std::mutex signal_mutex;
	std::mutex pc_mutex;     // the media threads take it for every frame
	bool closed = false;

	std::atomic<bool> stopping{false};
	std::atomic<uint32_t> next_frame_id{0};
	std::atomic<bool> idr_pending{false}; // skipped a frame: nothing goes out before a keyframe
	uint32_t last_idr_req_ms = 0;

	// Offer delivery: hold the offer until ICE gathering completes (capped by
	// a timer) so it carries all candidates — crucially the TURN relay
	// candidate, which takes a few seconds to allocate. Trickling it in late
	// lets a restrictive-NAT browser exhaust its checklist and give up before
	// the relay pair can form. Relay-only, the first relay candidate is enough,
	// and without one 10 ports are tried before an offer goes out all the same.
	// After the offer is sent, later candidates (if any) trickle normally.
	void send_offer_now();
	std::mutex offer_mutex;
	std::atomic<bool> offer_sent{false};
	std::thread offer_timer_thread;
	std::condition_variable offer_cv;
	bool offer_timer_stop = false;
	bool relay_silent = false;

	unsigned audio_samples_per_frame = 480;

	// pending keyframe if the video DC wasn't open yet
	std::mutex pending_mutex;
	std::vector<uint8_t> pending_keyframe;

	std::mutex queue_mutex;
	std::condition_variable queue_cv;
	std::deque<Job> queue;
	std::thread sender_thread;
};
