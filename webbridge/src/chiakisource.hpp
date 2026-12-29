// SPDX-License-Identifier: LicenseRef-AGPL-3.0-only-OpenSSL

#pragma once

#include "config.hpp"
#include "inputbudget.hpp"
#include "source.hpp"

#include <chiaki/session.h>

#include <nlohmann/json.hpp>

#include <atomic>
#include <chrono>
#include <condition_variable>
#include <mutex>
#include <thread>

// Runs a real Remote Play session against a registered console and adapts
// libchiaki's callbacks to the SourceSink interface.
class ChiakiSource : public Source
{
public:
	ChiakiSource(ConsoleConfig console, StreamProfile profile, const std::array<uint8_t, 8> &psn_account_id,
			uint32_t allowed_buttons);
	~ChiakiSource() override;

	bool start(SourceSink sink, std::string &error) override;
	void stop() override;
	void request_idr() override;
	void request_idr_later() override;
	void request_idr_for_viewers() override;
	void request_idr_for_seats() override;
	void handle_input(const std::string &json) override;
	void set_allowed_buttons(uint32_t mask) override;

	bool hevc() const { return profile.hevc; }

private:
	using Clock = std::chrono::steady_clock;

	void request_idr_unseen(const char *who);
	static bool video_cb(uint8_t *buf, size_t buf_size, int32_t frames_lost, bool frame_recovered, void *user);
	static void audio_header_cb(ChiakiAudioHeader *header, void *user);
	static void audio_frame_cb(uint8_t *buf, size_t buf_size, void *user);
	static void haptics_frame_cb(uint8_t *buf, size_t buf_size, void *user);
	static void event_cb(ChiakiEvent *event, void *user);

	void handle_controller_state(const nlohmann::json &j);
	void handle_motion(const nlohmann::json &j);
	void drop_blocked(); // state_mutex held
	void note_dropped(const char *why);
	void deadman_loop();
	void stop_deadman();
	void haptics_release_check();
	void send_haptic_rumble(uint8_t level);

	ConsoleConfig console;
	StreamProfile profile;
	std::array<uint8_t, 8> psn_account_id;

	ChiakiSession session{};
	ChiakiAudioSink audio_sink{};
	ChiakiAudioSink haptics_sink{};
	bool session_inited = false;
	std::atomic<bool> started{false};
	// cached SPS/PPS(/VPS) with start codes; written and read only on the
	// video callback thread
	std::vector<uint8_t> param_sets;

	SourceSink sink;

	std::chrono::milliseconds deadman_timeout{300};
	bool report_ds4 = false;

	std::mutex state_mutex;
	uint32_t allowed_buttons;
	ChiakiControllerState controller_state{};
	Clock::time_point last_controller_input{};
	bool neutral = true;
	InputBudget input_budget;
	Clock::time_point last_idr_request{};
	Clock::time_point drop_log_at{};
	unsigned dropped_since_log = 0;
	Clock::time_point block_log_at{};
	unsigned blocked_since_log = 0;
	uint32_t blocked_bits_since_log = 0;
	Clock::time_point deadman_log_at{};

	// Notes for video_cb, see request_idr_later().
	std::atomic<bool> player_wants_idr{false}, viewers_want_idr{false}, seats_want_idr{false};
	Clock::time_point last_viewer_idr_request{};
	Clock::time_point last_seat_idr_request{};

	std::thread deadman_thread;
	std::mutex deadman_mutex;
	std::condition_variable deadman_cv;
	bool deadman_stop = false;

	std::mutex haptic_mutex;
	uint32_t haptic_sum = 0;
	unsigned haptic_count = 0;
	uint8_t haptic_level = 0;
	Clock::time_point haptic_last_frame{};

	std::atomic<uint8_t> trigger_nibble{0};
	std::atomic<uint8_t> rumble_nibble{0};
	std::atomic<bool> triggers_off{false};
	std::atomic<bool> haptics_off{false};

	std::atomic<unsigned> rumble_events{0};
	std::atomic<unsigned> haptic_frames{0};
	std::atomic<unsigned> haptic_levels_sent{0};
	std::atomic<unsigned> trigger_effects{0};
};
