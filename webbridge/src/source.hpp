// SPDX-License-Identifier: LicenseRef-AGPL-3.0-only-OpenSSL

#pragma once

#include <cstdint>
#include <functional>
#include <string>

// Everything a media source (real chiaki session or demo generator) pushes
// out to the transport. Callbacks may be invoked from arbitrary source
// threads; the implementation behind them must be thread-safe.
struct SourceSink
{
	// One complete Annex-B access unit.
	std::function<void(const uint8_t *buf, size_t size, bool keyframe)> video_frame;
	// Opus frame, still encoded. samples_per_frame at rate hz (from stream header).
	std::function<void(unsigned rate, unsigned channels, unsigned samples_per_frame)> audio_header;
	std::function<void(const uint8_t *buf, size_t size)> audio_frame;
	// Out-of-band event for the browser, already formatted as input-DC JSON text.
	std::function<void(const std::string &json)> event;
	// Session ended. error=false for clean stop.
	std::function<void(const std::string &reason, bool error)> quit;
};

class Source
{
public:
	virtual ~Source() = default;
	// Sink must outlive the source or be safely disconnectable via stop().
	virtual bool start(SourceSink sink, std::string &error) = 0;
	virtual void stop() = 0;
	// Ask the source to produce a recovery keyframe soon. Called from the
	// source's own media threads (transport need_idr callbacks).
	virtual void request_idr() = 0;
	// Same, for callers on other threads (e.g. the signaling thread). Must not wait.
	virtual void request_idr_later() { request_idr(); }
	// Same, for those who only watch: the player's picture must not stop for
	// it, and asking too often does nothing.
	virtual void request_idr_for_viewers() { request_idr(); }
	// Same, for players 2 to 4: nobody's picture must stop for it. Called from any
	// thread, often, and must not wait.
	virtual void request_idr_for_seats() { request_idr(); }
	// Input-DC JSON from the browser ("cs", "mo", "pin", "micOn", ...).
	virtual void handle_input(const std::string &json) = 0;
	// Buttons the owner allows right now (bits as in buttons.hpp, plus PS).
	virtual void set_allowed_buttons(uint32_t mask) { (void)mask; }
	// Microphone PCM from the browser: 48 kHz mono s16le, any whole number of
	// samples per call (the source re-frames as needed).
	virtual void handle_mic_pcm(const uint8_t *buf, size_t size)
	{
		(void)buf;
		(void)size;
	}
};

struct StreamProfile
{
	unsigned width = 1280;
	unsigned height = 720;
	unsigned fps = 60;
	unsigned bitrate = 0; // kbps, 0 = preset default
	bool hevc = false;

	// The presets follow the GUI's mapping loosely; the console clamps anyway.
	unsigned kbps() const { return bitrate ? bitrate : height >= 1080 ? 15000 : height >= 720 ? 10000 : 4000; }
};
