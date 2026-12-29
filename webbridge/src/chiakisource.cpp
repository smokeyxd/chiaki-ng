// SPDX-License-Identifier: LicenseRef-AGPL-3.0-only-OpenSSL

#include "chiakisource.hpp"
#include "buttons.hpp"
#include "envflag.hpp"
#include "log.hpp"
#include "nalparse.hpp"

#include <chiaki/base64.h>
#include <chiaki/videoreceiver.h>

#include <nlohmann/json.hpp>

#include <algorithm>
#include <cmath>
#include <cstdlib>
#include <cstring>

using nlohmann::json;

namespace
{

constexpr uint32_t kTriggers = CHIAKI_CONTROLLER_ANALOG_BUTTON_L2 | CHIAKI_CONTROLLER_ANALOG_BUTTON_R2;

constexpr auto kIdrMinInterval = std::chrono::milliseconds(500);
constexpr auto kViewerIdrMinInterval = std::chrono::seconds(5);
constexpr auto kSeatIdrMinInterval = std::chrono::seconds(1);
constexpr auto kLogInterval = std::chrono::seconds(1);
constexpr auto kDeadmanLogInterval = std::chrono::seconds(10);
constexpr auto kDeadmanTick = std::chrono::milliseconds(50);

constexpr uint32_t kHapticMinStrength = 100;
constexpr uint32_t kHapticMinNonZero = 1 << 9;
constexpr uint32_t kHapticMaxStrength = 0xFFFF;
constexpr unsigned kHapticFramesPerLevel = 3;
constexpr auto kHapticRelease = std::chrono::milliseconds(150);

constexpr double kGyroMax = 30.0;
constexpr double kAccelMax = 5.0;

bool read_number(const json &j, const char *key, double def, double &out)
{
	const auto it = j.find(key);
	if(it == j.end())
	{
		out = def;
		return true;
	}
	if(!it->is_number())
		return false;
	out = it->get<double>();
	return std::isfinite(out);
}

double clampd(double v, double lo, double hi)
{
	return std::min(std::max(v, lo), hi);
}

uint8_t trigger_reduction(ChiakiDualSenseEffectIntensity i)
{
	switch(i)
	{
		case Off: return 0xF0;
		case Weak: return 0x90;
		case Medium: return 0x60;
		default: return 0x00;
	}
}

uint8_t rumble_reduction(ChiakiDualSenseEffectIntensity i)
{
	switch(i)
	{
		case Off: return 0x0F;
		case Weak: return 0x03;
		case Medium: return 0x02;
		default: return 0x00;
	}
}

const char *intensity_name(ChiakiDualSenseEffectIntensity i)
{
	switch(i)
	{
		case Off: return "off";
		case Weak: return "weak";
		case Medium: return "medium";
		case Strong: return "strong";
		default: return "unknown";
	}
}

} // namespace

ChiakiSource::ChiakiSource(ConsoleConfig console_, StreamProfile profile_, const std::array<uint8_t, 8> &psn_account_id_,
		uint32_t allowed_buttons_)
	: console(std::move(console_)), profile(profile_), psn_account_id(psn_account_id_), allowed_buttons(allowed_buttons_)
{
	chiaki_controller_state_set_idle(&controller_state);
	report_ds4 = env_flag_on("CHIAKI_REPORT_DS4");
	long deadman_ms = 300;
	if(!env_int_in_range("CHIAKI_DEADMAN_MS", 100, 2000, 300, deadman_ms))
		deadman_ms = 300;
	deadman_timeout = std::chrono::milliseconds(deadman_ms);
}

ChiakiSource::~ChiakiSource()
{
	stop();
}

bool ChiakiSource::start(SourceSink sink_, std::string &error)
{
	sink = std::move(sink_);

	ChiakiConnectInfo info = {};
	info.ps5 = console.ps5;
	info.host = console.host.c_str();
	static_assert(sizeof(info.regist_key) == 16, "regist key size");
	memcpy(info.regist_key, console.regist_key.data(), sizeof(info.regist_key));
	memcpy(info.morning, console.rp_key.data(), sizeof(info.morning));
	memcpy(info.psn_account_id, psn_account_id.data(), sizeof(info.psn_account_id));
	info.video_profile.width = profile.width;
	info.video_profile.height = profile.height;
	info.video_profile.max_fps = profile.fps;
	info.video_profile.codec = profile.hevc ? CHIAKI_CODEC_H265 : CHIAKI_CODEC_H264;
	info.video_profile.bitrate = profile.kbps();
	info.video_profile_auto_downgrade = true;
	info.enable_keyboard = false;
	info.enable_dualsense = !report_ds4;
	info.audio_video_disabled = CHIAKI_NONE_DISABLED;
	info.packet_loss_max = 0.05;
	info.enable_idr_on_fec_failure = true;

	ChiakiErrorCode err = chiaki_session_init(&session, &info, bridge_log());
	if(err != CHIAKI_ERR_SUCCESS)
	{
		error = std::string("session init failed: ") + chiaki_error_string(err);
		return false;
	}
	session_inited = true;

	chiaki_session_set_video_sample_cb(&session, video_cb, this);
	audio_sink.user = this;
	audio_sink.header_cb = audio_header_cb;
	audio_sink.frame_cb = audio_frame_cb;
	chiaki_session_set_audio_sink(&session, &audio_sink);
	if(info.enable_dualsense)
	{
		haptics_sink.user = this;
		haptics_sink.frame_cb = haptics_frame_cb;
		chiaki_session_set_haptics_sink(&session, &haptics_sink);
	}
	chiaki_session_set_event_cb(&session, event_cb, this);

	err = chiaki_session_start(&session);
	if(err != CHIAKI_ERR_SUCCESS)
	{
		error = std::string("session start failed: ") + chiaki_error_string(err);
		chiaki_session_fini(&session);
		session_inited = false;
		return false;
	}
	{
		std::lock_guard<std::mutex> lock(state_mutex);
		last_controller_input = Clock::now();
		neutral = true;
	}
	started = true;
	{
		std::lock_guard<std::mutex> lock(deadman_mutex);
		deadman_stop = false;
	}
	deadman_thread = std::thread([this] { deadman_loop(); });
	CHIAKI_LOGI(bridge_log(), "webbridge: session started to %s (%s, %ux%u@%u %s)",
			console.host.c_str(), console.ps5 ? "PS5" : "PS4",
			profile.width, profile.height, profile.fps, profile.hevc ? "hevc" : "h264");
	CHIAKI_LOGI(bridge_log(), "webbridge: input policy: mic off, login PIN off, dead-man %lld ms",
			(long long)deadman_timeout.count());
	if(report_ds4)
		CHIAKI_LOGI(bridge_log(), "webbridge: controller reported as a DualShock 4 (CHIAKI_REPORT_DS4)");
	else
		CHIAKI_LOGI(bridge_log(), "webbridge: controller reported as a DualSense; haptics go to the page raw and as rumble, "
				"trigger effects as sent");
	return true;
}

void ChiakiSource::stop()
{
	stop_deadman();
	if(started.exchange(false))
	{
		{
			std::lock_guard<std::mutex> barrier(state_mutex);
		}
		chiaki_session_stop(&session);
		chiaki_session_join(&session);
	}
	if(session_inited)
	{
		chiaki_session_fini(&session);
		session_inited = false;
	}
}

void ChiakiSource::request_idr()
{
	if(!started)
		return;
	// Explicitly ask the console for an IDR (the desktop client's path). The
	// console uses long GOPs during gameplay, so it will NOT emit a keyframe
	// on its own — only this Takion IDRREQUEST reliably produces one. (The
	// old approach of just returning false from the video callback merely
	// reports a corrupt frame and does not force a keyframe here.)
	ChiakiErrorCode err = chiaki_session_request_idr(&session);
	if(err == CHIAKI_ERR_SUCCESS)
	{
		// Discard deltas until the IDR lands so libchiaki stops logging
		// "missing reference frame" for every frame in the gap.
		if(session.stream_connection.video_receiver)
			chiaki_video_receiver_set_waiting_for_idr(session.stream_connection.video_receiver, true);
	}
	else
		CHIAKI_LOGW(bridge_log(), "webbridge: IDR request failed: %s", chiaki_error_string(err));
}

// Asked by video_cb with the next frame, as those below. Before the first one,
// and once the console has hung up, libchiaki's mutexes for sending do not
// exist, and whoever asks would wait for them for good. The transport need_idr
// callbacks of player 1 run on that thread already and use request_idr().
void ChiakiSource::request_idr_later()
{
	player_wants_idr = true;
}

void ChiakiSource::request_idr_for_viewers()
{
	viewers_want_idr = true;
}

void ChiakiSource::request_idr_for_seats()
{
	seats_want_idr = true;
}

// Not request_idr(): that one discards the player's frames until the keyframe
// is there, which is right only for a player who cannot decode them anyway.
void ChiakiSource::request_idr_unseen(const char *who)
{
	const ChiakiErrorCode err = chiaki_session_request_idr(&session);
	if(err != CHIAKI_ERR_SUCCESS)
		CHIAKI_LOGW(bridge_log(), "webbridge: IDR request for %s failed: %s", who, chiaki_error_string(err));
}

bool ChiakiSource::video_cb(uint8_t *buf, size_t buf_size, int32_t frames_lost, bool frame_recovered, void *user)
{
	auto *self = static_cast<ChiakiSource *>(user);
	NalScanResult scan = scan_annexb(buf, buf_size, self->profile.hevc);

	// The console sends SPS/PPS(/VPS) only once, in a separate header AU at
	// stream start. A browser whose DataChannel opens later (or that drops
	// that one frame) can never configure its decoder. Cache the parameter
	// sets and prepend them to every keyframe that lacks them, so any
	// keyframe is a valid decoder entry point.
	if(scan.parameter_sets)
		self->param_sets = extract_param_sets(buf, buf_size, self->profile.hevc);
	if(self->sink.video_frame)
	{
		if(scan.keyframe && !scan.parameter_sets && !self->param_sets.empty())
		{
			std::vector<uint8_t> au;
			au.reserve(self->param_sets.size() + buf_size);
			au.insert(au.end(), self->param_sets.begin(), self->param_sets.end());
			au.insert(au.end(), buf, buf + buf_size);
			self->sink.video_frame(au.data(), au.size(), true);
		}
		else
			self->sink.video_frame(buf, buf_size, scan.keyframe || scan.parameter_sets);
	}
	const auto now = Clock::now();
	if(self->player_wants_idr.exchange(false))
		self->request_idr();
	// Not kept when it is too early: Broadcast asks again with every frame.
	if(self->viewers_want_idr.exchange(false) && now - self->last_viewer_idr_request >= kViewerIdrMinInterval)
	{
		self->last_viewer_idr_request = now;
		self->request_idr_unseen("the viewers");
	}
	if(self->seats_want_idr && now - self->last_seat_idr_request >= kSeatIdrMinInterval)
	{
		self->seats_want_idr = false;
		self->last_seat_idr_request = now;
		self->request_idr_unseen("players 2 to 4");
	}
	(void)frames_lost;
	(void)frame_recovered;
	return true;
}

void ChiakiSource::audio_header_cb(ChiakiAudioHeader *header, void *user)
{
	auto *self = static_cast<ChiakiSource *>(user);
	CHIAKI_LOGI(bridge_log(), "webbridge: audio header rate=%u ch=%u frame=%u",
			(unsigned)header->rate, (unsigned)header->channels, (unsigned)header->frame_size);
	if(self->sink.audio_header)
		self->sink.audio_header(header->rate, header->channels, header->frame_size);
}

void ChiakiSource::audio_frame_cb(uint8_t *buf, size_t buf_size, void *user)
{
	auto *self = static_cast<ChiakiSource *>(user);
	if(self->sink.audio_frame)
		self->sink.audio_frame(buf, buf_size);
}

void ChiakiSource::haptics_frame_cb(uint8_t *buf, size_t buf_size, void *user)
{
	auto *self = static_cast<ChiakiSource *>(user);
	const size_t sample_size = 2 * sizeof(int16_t);
	if(buf_size == 0 || buf_size % sample_size != 0)
		return;
	if(self->haptic_frames++ == 0)
		CHIAKI_LOGI(bridge_log(), "webbridge: haptics audio arriving (%u-byte frames), passed on raw and as rumble", (unsigned)buf_size);

	if(!self->haptics_off && self->sink.event)
	{
		std::string b64(4 * ((buf_size + 2) / 3) + 1, '\0');
		if(chiaki_base64_encode(buf, buf_size, b64.data(), b64.size()) == CHIAKI_ERR_SUCCESS)
		{
			b64.pop_back();
			self->sink.event(json{{"t", "haptics"}, {"d", b64}}.dump());
		}
	}

	const size_t samples = buf_size / sample_size;
	uint64_t sum_l = 0, sum_r = 0;
	for(size_t i = 0; i < samples; i++)
	{
		int16_t l, r;
		memcpy(&l, buf + i * sample_size, sizeof(l));
		memcpy(&r, buf + i * sample_size + sizeof(l), sizeof(r));
		sum_l += static_cast<uint32_t>(std::abs(static_cast<int32_t>(l))) * 2;
		sum_r += static_cast<uint32_t>(std::abs(static_cast<int32_t>(r))) * 2;
	}
	uint32_t left = static_cast<uint32_t>(sum_l / samples);
	uint32_t right = static_cast<uint32_t>(sum_r / samples);
	left = left > kHapticMinStrength ? std::max(left, kHapticMinNonZero) : 0;
	right = right > kHapticMinStrength ? std::max(right, kHapticMinNonZero) : 0;
	const uint32_t strength = std::min(std::max(left, right), kHapticMaxStrength);

	std::lock_guard<std::mutex> lock(self->haptic_mutex);
	self->haptic_last_frame = Clock::now();
	self->haptic_sum += strength;
	if(++self->haptic_count < kHapticFramesPerLevel)
		return;
	const auto level = static_cast<uint8_t>((self->haptic_sum / kHapticFramesPerLevel) >> 8);
	self->haptic_sum = 0;
	self->haptic_count = 0;
	if(level != self->haptic_level)
		self->send_haptic_rumble(level);
}

void ChiakiSource::send_haptic_rumble(uint8_t level)
{
	haptic_level = level;
	haptic_levels_sent++;
	if(sink.event)
		sink.event(json{{"t", "rumble"}, {"l", level}, {"r", level}, {"h", 1}}.dump());
}

void ChiakiSource::haptics_release_check()
{
	std::lock_guard<std::mutex> lock(haptic_mutex);
	if(haptic_level && Clock::now() - haptic_last_frame >= kHapticRelease)
	{
		haptic_sum = 0;
		haptic_count = 0;
		send_haptic_rumble(0);
	}
}

void ChiakiSource::event_cb(ChiakiEvent *event, void *user)
{
	auto *self = static_cast<ChiakiSource *>(user);
	auto send = [self](const json &j) {
		if(self->sink.event)
			self->sink.event(j.dump());
	};
	switch(event->type)
	{
		case CHIAKI_EVENT_CONNECTED:
			CHIAKI_LOGI(bridge_log(), "webbridge: session connected");
			break;
		case CHIAKI_EVENT_RUMBLE:
			if(self->rumble_events++ == 0)
				CHIAKI_LOGI(bridge_log(), "webbridge: rumble events arriving from the console");
			send({{"t", "rumble"}, {"l", event->rumble.left}, {"r", event->rumble.right}});
			break;
		case CHIAKI_EVENT_LED_COLOR:
			send({{"t", "led"}, {"r", event->led_state[0]}, {"g", event->led_state[1]}, {"b", event->led_state[2]}});
			break;
		case CHIAKI_EVENT_HAPTIC_INTENSITY:
			self->rumble_nibble = rumble_reduction(event->intensity);
			self->haptics_off = event->intensity == Off;
			CHIAKI_LOGI(bridge_log(), "webbridge: console vibration intensity: %s", intensity_name(event->intensity));
			break;
		case CHIAKI_EVENT_TRIGGER_INTENSITY:
			self->trigger_nibble = trigger_reduction(event->intensity);
			self->triggers_off = event->intensity == Off;
			CHIAKI_LOGI(bridge_log(), "webbridge: console trigger effect intensity: %s", intensity_name(event->intensity));
			break;
		case CHIAKI_EVENT_TRIGGER_EFFECTS:
		{
			if(self->triggers_off)
				break;
			if(self->trigger_effects++ == 0)
				CHIAKI_LOGI(bridge_log(), "webbridge: trigger effects arriving from the console");
			const ChiakiTriggerEffectsEvent &te = event->trigger_effects;
			send({{"t", "trigger"},
				{"lt", te.type_left}, {"l", std::vector<uint8_t>(te.left, te.left + sizeof(te.left))},
				{"rt", te.type_right}, {"r", std::vector<uint8_t>(te.right, te.right + sizeof(te.right))},
				{"i", static_cast<uint8_t>(self->trigger_nibble.load() | self->rumble_nibble.load())}});
			break;
		}
		case CHIAKI_EVENT_LOGIN_PIN_REQUEST:
			CHIAKI_LOGW(bridge_log(), "webbridge: console asks for a login PIN; client PIN entry is disabled, ending session");
			if(self->sink.quit)
				self->sink.quit("console requires a login PIN (not supported by this bridge)", true);
			break;
		case CHIAKI_EVENT_NICKNAME_RECEIVED:
			send({{"t", "nickname"}, {"name", std::string(event->server_nickname, strnlen(event->server_nickname, sizeof(event->server_nickname)))}});
			break;
		case CHIAKI_EVENT_QUIT:
		{
			const char *reason = chiaki_quit_reason_string(event->quit.reason);
			bool error = chiaki_quit_reason_is_error(event->quit.reason);
			CHIAKI_LOGI(bridge_log(), "webbridge: session quit: %s", reason);
			CHIAKI_LOGI(bridge_log(), "webbridge: rumble this session: %u rumble events from the console, "
					"%u haptics frames, %u levels sent from haptics, %u trigger effects",
					self->rumble_events.load(), self->haptic_frames.load(), self->haptic_levels_sent.load(),
					self->trigger_effects.load());
			if(self->sink.quit)
				self->sink.quit(reason ? reason : "unknown", error);
			break;
		}
		default:
			break;
	}
}

void ChiakiSource::handle_input(const std::string &msg)
{
	if(!started)
		return;
	if(msg.size() > kMaxInputMessageBytes)
	{
		note_dropped("oversized message");
		return;
	}
	bool within_rate;
	{
		std::lock_guard<std::mutex> lock(state_mutex);
		within_rate = input_budget.take();
	}
	if(!within_rate)
	{
		note_dropped("rate limit");
		return;
	}

	const json j = json::parse(msg, nullptr, false);
	const auto t_it = j.is_object() ? j.find("t") : j.end();
	if(t_it == j.end() || !t_it->is_string())
	{
		note_dropped("malformed message");
		return;
	}
	const std::string t = t_it->get<std::string>();
	if(t == "cs")
		handle_controller_state(j);
	else if(t == "mo")
		handle_motion(j);
	else if(t == "idr")
	{
		std::lock_guard<std::mutex> lock(state_mutex);
		const auto now = Clock::now();
		if(now - last_idr_request >= kIdrMinInterval)
		{
			last_idr_request = now;
			request_idr_later();
		}
	}
	else if(t == "micOn" || t == "micOff")
		note_dropped("microphone request (disabled)");
	else if(t == "pin")
		note_dropped("login PIN from client (disabled)");
	else
		note_dropped("unknown message type");
}

void ChiakiSource::handle_controller_state(const json &j)
{
	const auto b = j.find("b");
	if(b == j.end() || !b->is_number_unsigned() || b->get<uint64_t>() > 0xffffffffu)
	{
		note_dropped("malformed controller state");
		return;
	}
	double l2, r2, lx, ly, rx, ry;
	if(!read_number(j, "l2", 0, l2) || !read_number(j, "r2", 0, r2)
			|| !read_number(j, "lx", 0, lx) || !read_number(j, "ly", 0, ly)
			|| !read_number(j, "rx", 0, rx) || !read_number(j, "ry", 0, ry))
	{
		note_dropped("malformed controller state");
		return;
	}

	ChiakiControllerTouch touches[CHIAKI_CONTROLLER_TOUCHES_MAX];
	for(auto &touch : touches)
	{
		touch.id = -1;
		touch.x = 0;
		touch.y = 0;
	}
	const auto tp = j.find("tp");
	if(tp != j.end())
	{
		if(!tp->is_array() || tp->size() > CHIAKI_CONTROLLER_TOUCHES_MAX)
		{
			note_dropped("malformed touch list");
			return;
		}
		size_t i = 0;
		for(const auto &p : *tp)
		{
			if(!p.is_array() || p.size() != 3 || !p[0].is_number_integer() || !p[1].is_number() || !p[2].is_number()
					|| !std::isfinite(p[1].get<double>()) || !std::isfinite(p[2].get<double>()))
			{
				note_dropped("malformed touch point");
				return;
			}
			touches[i].id = (int8_t)(p[0].get<int64_t>() & 0x7f);
			touches[i].x = (uint16_t)clampd(p[1].get<double>(), 0, 1920);
			touches[i].y = (uint16_t)clampd(p[2].get<double>(), 0, 942);
			i++;
		}
	}

	const uint32_t requested = (uint32_t)b->get<uint64_t>();

	bool log_block = false;
	unsigned block_count = 0;
	uint32_t block_bits = 0;
	{
		std::lock_guard<std::mutex> lock(state_mutex);
		if(!started)
			return;
		ChiakiControllerState &s = controller_state;
		s.buttons = requested & ~kTriggers; // L2/R2 only count through their analog fields
		s.l2_state = (uint8_t)clampd(l2, 0, 255);
		s.r2_state = (uint8_t)clampd(r2, 0, 255);
		s.left_x = (int16_t)clampd(lx, -32768, 32767);
		s.left_y = (int16_t)clampd(ly, -32768, 32767);
		s.right_x = (int16_t)clampd(rx, -32768, 32767);
		s.right_y = (int16_t)clampd(ry, -32768, 32767);
		for(size_t i = 0; i < CHIAKI_CONTROLLER_TOUCHES_MAX; i++)
			s.touches[i] = touches[i];
		const uint32_t blocked = ((requested & ~kTriggers) | (s.l2_state ? CHIAKI_CONTROLLER_ANALOG_BUTTON_L2 : 0)
				| (s.r2_state ? CHIAKI_CONTROLLER_ANALOG_BUTTON_R2 : 0)) & ~allowed_buttons;
		drop_blocked();
		chiaki_session_set_controller_state(&session, &s);
		const auto now = Clock::now();
		last_controller_input = now;
		neutral = false;
		if(blocked)
		{
			blocked_since_log++;
			blocked_bits_since_log |= blocked;
			if(now - block_log_at >= kLogInterval)
			{
				block_log_at = now;
				log_block = true;
				block_count = blocked_since_log;
				block_bits = blocked_bits_since_log;
				blocked_since_log = 0;
				blocked_bits_since_log = 0;
			}
		}
	}
	if(log_block)
		CHIAKI_LOGW(bridge_log(), "webbridge: input filter blocked %s in %u message(s)",
				button_list(block_bits).c_str(), block_count);
}

void ChiakiSource::drop_blocked()
{
	ChiakiControllerState &s = controller_state;
	s.buttons &= allowed_buttons;
	if(!(allowed_buttons & CHIAKI_CONTROLLER_ANALOG_BUTTON_L2))
		s.l2_state = 0;
	if(!(allowed_buttons & CHIAKI_CONTROLLER_ANALOG_BUTTON_R2))
		s.r2_state = 0;
	if(!(allowed_buttons & CHIAKI_CONTROLLER_BUTTON_TOUCHPAD))
		for(auto &touch : s.touches)
			touch.id = -1;
}

// Also lets go of a button that is held while it gets blocked, without waiting
// for the page's next message.
void ChiakiSource::set_allowed_buttons(uint32_t mask)
{
	std::lock_guard<std::mutex> lock(state_mutex);
	allowed_buttons = mask;
	drop_blocked();
	if(started)
		chiaki_session_set_controller_state(&session, &controller_state);
}

void ChiakiSource::handle_motion(const json &j)
{
	double gx, gy, gz, ax, ay, az, ox, oy, oz, ow;
	if(!read_number(j, "gx", 0, gx) || !read_number(j, "gy", 0, gy) || !read_number(j, "gz", 0, gz)
			|| !read_number(j, "ax", 0, ax) || !read_number(j, "ay", 1, ay) || !read_number(j, "az", 0, az)
			|| !read_number(j, "ox", 0, ox) || !read_number(j, "oy", 0, oy) || !read_number(j, "oz", 0, oz)
			|| !read_number(j, "ow", 1, ow))
	{
		note_dropped("malformed motion");
		return;
	}
	std::lock_guard<std::mutex> lock(state_mutex);
	if(!started)
		return;
	ChiakiControllerState &s = controller_state;
	s.gyro_x = (float)clampd(gx, -kGyroMax, kGyroMax);
	s.gyro_y = (float)clampd(gy, -kGyroMax, kGyroMax);
	s.gyro_z = (float)clampd(gz, -kGyroMax, kGyroMax);
	s.accel_x = (float)clampd(ax, -kAccelMax, kAccelMax);
	s.accel_y = (float)clampd(ay, -kAccelMax, kAccelMax);
	s.accel_z = (float)clampd(az, -kAccelMax, kAccelMax);
	s.orient_x = (float)clampd(ox, -1, 1);
	s.orient_y = (float)clampd(oy, -1, 1);
	s.orient_z = (float)clampd(oz, -1, 1);
	s.orient_w = (float)clampd(ow, -1, 1);
	chiaki_session_set_controller_state(&session, &s);
}

void ChiakiSource::note_dropped(const char *why)
{
	unsigned count;
	{
		std::lock_guard<std::mutex> lock(state_mutex);
		dropped_since_log++;
		const auto now = Clock::now();
		if(now - drop_log_at < kLogInterval)
			return;
		drop_log_at = now;
		count = dropped_since_log;
		dropped_since_log = 0;
	}
	CHIAKI_LOGW(bridge_log(), "webbridge: input filter dropped %u message(s) (latest: %s)", count, why);
}

void ChiakiSource::deadman_loop()
{
	std::unique_lock<std::mutex> lock(deadman_mutex);
	while(!deadman_stop)
	{
		deadman_cv.wait_for(lock, kDeadmanTick, [this] { return deadman_stop; });
		if(deadman_stop)
			break;
		bool log_it = false;
		{
			std::lock_guard<std::mutex> slock(state_mutex);
			const auto now = Clock::now();
			if(started && !neutral && now - last_controller_input >= deadman_timeout)
			{
				chiaki_controller_state_set_idle(&controller_state);
				chiaki_session_set_controller_state(&session, &controller_state);
				neutral = true;
				if(now - deadman_log_at >= kDeadmanLogInterval)
				{
					deadman_log_at = now;
					log_it = true;
				}
			}
		}
		if(log_it)
			CHIAKI_LOGI(bridge_log(), "webbridge: dead-man: no controller input for %lld ms, controller set to neutral",
					(long long)deadman_timeout.count());
		haptics_release_check();
	}
}

void ChiakiSource::stop_deadman()
{
	{
		std::lock_guard<std::mutex> lock(deadman_mutex);
		deadman_stop = true;
	}
	deadman_cv.notify_all();
	if(deadman_thread.joinable())
		deadman_thread.join();
}
