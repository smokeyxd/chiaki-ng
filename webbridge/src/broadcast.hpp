// SPDX-License-Identifier: LicenseRef-AGPL-3.0-only-OpenSSL

#pragma once

#include <rtc/rtc.hpp>

#include <atomic>
#include <chrono>
#include <condition_variable>
#include <cstdint>
#include <deque>
#include <functional>
#include <memory>
#include <mutex>
#include <string>
#include <thread>
#include <vector>

// One copy of the running game for Cloudflare's SFU, which hands it on to
// everybody who watches. It must never hold up the player's game: the source's
// threads only leave a copy of each frame in a queue, the rest happens on a
// thread of its own, and what cannot go out is dropped.
class Broadcast
{
public:
	struct Offer
	{
		std::string sdp, video_mid, audio_mid;
	};

	// hevc: the game is in H.265, otherwise in H.264. need_keyframe: called with
	// every frame until a keyframe comes; whoever answers it decides how often
	// the console is really asked.
	Broadcast(bool hevc, std::function<void()> need_keyframe);
	~Broadcast();

	// Both throw when it cannot be done. The offer has all candidates in it.
	Offer offer();
	// true as soon as it is connected, false (and closed) if it is not after
	// kConnectTimeout.
	bool answer(const std::string &sdp);
	void close();

	void send_video(const uint8_t *data, size_t size);
	void send_audio(const uint8_t *data, size_t size);

private:
	using Clock = std::chrono::steady_clock;

	static constexpr auto kConnectTimeout = std::chrono::seconds(6);
	// 1.5 s of picture and sound: more waits only if sending is stuck.
	static constexpr size_t kMaxQueuedFrames = 240;

	struct Frame
	{
		std::vector<uint8_t> data;
		bool video;
		Clock::time_point at;
	};

	// What the library's callbacks touch. They hold it themselves: the last of
	// them can still run when the Broadcast is gone (see relay.cpp).
	struct State
	{
		std::mutex mutex;
		std::condition_variable cv;
		bool gathered = false;
		bool ended = false;
		std::atomic<bool> connected{false};
		std::atomic<bool> keyframe_wanted{true};
	};

	class Pacer;

	void push(const uint8_t *data, size_t size, bool video);
	void sender_loop();
	void send(const Frame &frame);

	const bool hevc;
	const std::function<void()> need_keyframe;
	const std::shared_ptr<State> state = std::make_shared<State>();
	const std::shared_ptr<Pacer> pacer;

	std::mutex pc_mutex;
	bool closed = false;
	std::shared_ptr<rtc::PeerConnection> pc;
	// Set before the first frame is queued, then left alone.
	std::shared_ptr<rtc::Track> video_track;
	std::shared_ptr<rtc::Track> audio_track;
	std::shared_ptr<rtc::RtpPacketizationConfig> audio_rtp_config;

	// Sending thread only.
	const Clock::time_point created = Clock::now();
	bool started = false;

	std::mutex queue_mutex;
	std::condition_variable queue_cv;
	std::deque<Frame> queue;
	bool stopping = false;
	bool overrun = false;
	std::mutex join_mutex;
	std::thread sender_thread;
};
