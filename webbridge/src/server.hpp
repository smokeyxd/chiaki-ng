// SPDX-License-Identifier: LicenseRef-AGPL-3.0-only-OpenSSL

#pragma once

#include "broadcast.hpp"
#include "buttons.hpp"
#include "config.hpp"
#include "discoverymgr.hpp"
#include "source.hpp"
#include "ticket.hpp"
#include "transport.hpp"

#include <rtc/rtc.hpp>

#include <chrono>
#include <memory>
#include <mutex>
#include <random>
#include <string>
#include <thread>
#include <vector>

namespace httplib
{
class Server;
struct Request;
struct Response;
}

struct ServerOptions
{
	uint16_t http_port = 9080;
	uint16_t ws_port = 9081;
	std::string bind_address = "127.0.0.1";
	std::string frontend_dir = "frontend";
};

class BridgeServer
{
public:
	BridgeServer(ServerOptions options, Config &config);
	~BridgeServer();

	bool start();
	void stop();

private:
	// Player 2, 3 or 4: a connection of its own to the running game. What it
	// sends goes back on its socket, never to the console.
	struct Seat
	{
		int number;
		std::shared_ptr<rtc::WebSocket> ws;
		std::shared_ptr<Transport> transport;
	};

	// One active streaming client and its session. The transport can be
	// swapped mid-session (WebRTC -> WebSocket fallback) without touching
	// the source; senders go through get_transport().
	struct Stream
	{
		std::shared_ptr<rtc::WebSocket> ws;
		std::shared_ptr<Source> source;
		uint64_t id = 0;
		const std::chrono::steady_clock::time_point started = std::chrono::steady_clock::now();
		// Guarded by stream_mutex. Kept here so that it ends with the session:
		// the next player always starts without PS.
		bool ps_allowed = false;

		std::mutex transport_mutex;
		std::shared_ptr<Transport> transport;

		// audio params cached so a swapped-in transport can be primed
		std::mutex audio_mutex;
		unsigned audio_rate = 0, audio_channels = 0, audio_spf = 0;

		// What those who watch get; null while nobody does. The media threads
		// take the mutex for every frame, so nobody may wait while holding it.
		std::mutex broadcast_mutex;
		std::shared_ptr<Broadcast> broadcast;
		bool ended = false;
		bool hevc = false;

		nlohmann::json info;

		// Players 2 to 4. The media threads take this mutex too for every frame.
		std::mutex seats_mutex;
		std::vector<std::shared_ptr<Seat>> seats;
		bool seats_ended = false; // no new seat after this

		std::shared_ptr<Transport> get_transport()
		{
			std::lock_guard<std::mutex> lock(transport_mutex);
			return transport;
		}

		// Returns the one before, for the caller to close. false: the game is over.
		bool swap_broadcast(std::shared_ptr<Broadcast> &b)
		{
			std::lock_guard<std::mutex> lock(broadcast_mutex);
			if(b && ended)
				return false;
			broadcast.swap(b);
			return true;
		}

		template<typename F> void for_seats(F f)
		{
			std::lock_guard<std::mutex> lock(seats_mutex);
			for(const auto &seat : seats)
				f(*seat);
		}

		std::shared_ptr<Seat> find_seat(const std::shared_ptr<rtc::WebSocket> &seat_ws);
		// Why not, or null when it is in.
		const char *add_seat(const std::shared_ptr<Seat> &seat);
		void end_seat(const std::shared_ptr<Seat> &seat, const std::string &reason, bool error);

		void end();
	};

	void setup_rest();
	void handle_watch(const httplib::Request &req, httplib::Response &res);
	bool reject_by_gate(const httplib::Request &req, httplib::Response &res) const;
	void on_ws_client(std::shared_ptr<rtc::WebSocket> ws);
	void handle_ws_message(std::shared_ptr<rtc::WebSocket> ws, const std::string &msg);
	void handle_ws_binary(std::shared_ptr<rtc::WebSocket> ws, const uint8_t *data, size_t size);
	void start_stream(std::shared_ptr<rtc::WebSocket> ws, const nlohmann::json &msg);
	void join_stream(std::shared_ptr<rtc::WebSocket> ws, const nlohmann::json &msg);
	void switch_transport(std::shared_ptr<rtc::WebSocket> ws, const nlohmann::json &msg);
	void stop_stream(const std::shared_ptr<rtc::WebSocket> &ws, const std::string &reason, bool error, bool notify);
	// Both: stream_mutex held.
	uint32_t allowed_buttons(const Stream &s) const;
	nlohmann::json buttons_state() const;
	void send_allowed_buttons(Stream &s); // without stream_mutex

	Transport::Callbacks make_transport_callbacks(const std::shared_ptr<rtc::WebSocket> &ws,
			const std::weak_ptr<Stream> &weak_stream, bool webrtc);

	static void ws_send_json(const std::shared_ptr<rtc::WebSocket> &ws, const nlohmann::json &j);

	ServerOptions options;
	Config &config;
	DiscoveryManager discovery;

	std::vector<std::string> allowed_http_hosts;
	std::vector<std::string> allowed_origins;

	std::unique_ptr<TicketVerifier> tickets;

	std::unique_ptr<httplib::Server> http;
	std::thread http_thread;
	std::unique_ptr<rtc::WebSocketServer> ws_server;

	std::mutex buttons_mutex; // orders the "buttons" messages; taken before stream_mutex and seats_mutex
	std::mutex stream_mutex;
	std::shared_ptr<Stream> stream; // null when idle
	uint32_t blocked_buttons = kBlockedByDefault;
	// Starts anywhere, so an id from before a restart does not match again.
	uint64_t last_stream_id = (uint64_t)std::random_device{}() << 16;

	// keep connected signaling clients alive (rtc::WebSocketServer hands out
	// shared_ptrs but does not retain them)
	std::mutex clients_mutex;
	std::vector<std::shared_ptr<rtc::WebSocket>> clients;
	size_t allowed_clients = 0;
};
