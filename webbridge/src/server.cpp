// SPDX-License-Identifier: LicenseRef-AGPL-3.0-only-OpenSSL

#include "server.hpp"
#include "chiakisource.hpp"
#include "envflag.hpp"
#include "inputbudget.hpp"
#ifdef CHIAKI_WEBBRIDGE_DEMO
#include "demosource.hpp"
#endif
#include "log.hpp"
#include "registration.hpp"
#include "relay.hpp"
#include "wstransport.hpp"

#include <chiaki/base64.h>

#include <httplib.h>

#include <openssl/crypto.h>

#if __has_include(<rtc/version.h>)
#include <rtc/version.h>
#endif
#if !defined(RTC_VERSION_MAJOR) || (RTC_VERSION_MAJOR == 0 && RTC_VERSION_MINOR < 25)
#error "chiaki-webbridge needs libdatachannel >= 0.25.0 (rtc::WebSocket::requestHeaders, used for the signaling Origin/Host check)"
#endif

#include <algorithm>
#include <atomic>
#include <chrono>
#include <cstring>
#include <ctime>

using nlohmann::json;

static const char *BRIDGE_VERSION = "0.1.0";

// Only the home agent should hold signaling sockets, one for each player; a few
// spare slots cover reconnects and the stock frontend during LAN tests. Counts
// accepted sockets only (see on_ws_client).
static constexpr size_t kMaxSignalingClients = 8;
static constexpr size_t kMaxSignalingSockets = 64;
static constexpr size_t kMaxSignalingMessageBytes = 64 * 1024;

static constexpr size_t kMinWebTokenLength = 32;

static std::string web_token()
{
	const char *t = std::getenv("CHIAKI_WEB_TOKEN");
	return t ? t : "";
}

static bool token_equals(const std::string &given, const std::string &expected)
{
	return !expected.empty() && given.size() == expected.size()
		&& CRYPTO_memcmp(given.data(), expected.data(), expected.size()) == 0;
}

static bool request_authorized(const httplib::Request &req)
{
	return token_equals(req.get_header_value("X-Auth-Token"), web_token());
}

static std::string to_lower_ascii(std::string s)
{
	for(auto &c : s)
		if(c >= 'A' && c <= 'Z')
			c = (char)(c - 'A' + 'a');
	return s;
}

static std::string trim_ascii(const std::string &s)
{
	const size_t b = s.find_first_not_of(" \t");
	if(b == std::string::npos)
		return "";
	return s.substr(b, s.find_last_not_of(" \t") - b + 1);
}

static std::vector<std::string> split_list(const std::string &list)
{
	std::vector<std::string> out;
	size_t pos = 0;
	while(pos <= list.size())
	{
		const size_t comma = std::min(list.find(',', pos), list.size());
		const std::string item = to_lower_ascii(trim_ascii(list.substr(pos, comma - pos)));
		if(!item.empty())
			out.push_back(item);
		pos = comma + 1;
	}
	return out;
}

static std::string log_safe(const std::string &s, size_t max_len)
{
	std::string out;
	for(char c : s)
	{
		if(out.size() >= max_len)
		{
			out += "...";
			break;
		}
		out += (c >= 0x20 && c < 0x7f) ? c : '?';
	}
	return out;
}

static std::vector<std::string> loopback_authorities(const std::string &bind_address, uint16_t port)
{
	const std::string p = std::to_string(port);
	std::vector<std::string> out = {"127.0.0.1:" + p, "localhost:" + p, "[::1]:" + p};
	const std::string own = (bind_address.find(':') != std::string::npos ? "[" + bind_address + "]" : bind_address) + ":" + p;
	if(std::find(out.begin(), out.end(), own) == out.end())
		out.push_back(own);
	return out;
}

static bool in_list(const std::vector<std::string> &list, const std::string &value)
{
	return std::find(list.begin(), list.end(), value) != list.end();
}

static bool is_json_content_type(const std::string &content_type)
{
	return to_lower_ascii(trim_ascii(content_type.substr(0, content_type.find(';')))) == "application/json";
}

static bool ws_transport_allowed()
{
	return env_flag_on("CHIAKI_ALLOW_WS_TRANSPORT");
}

static bool reject_unauthorized(const httplib::Request &req, httplib::Response &res)
{
	if(request_authorized(req))
		return false;
	res.status = 401;
	res.set_content("{\"error\":\"unauthorized\"}", "application/json");
	return true;
}

// Mint short-lived STUN/TURN credentials from Cloudflare's TURN service
// (CHIAKI_TURN_KEY_ID / CHIAKI_TURN_API_TOKEN in the environment / .env).
// Returns the ready-to-use RTCPeerConnection iceServers array — cached until
// shortly before the credentials expire. Empty array when unconfigured or the
// API is unreachable (WebRTC then runs STUN-only, as before).
static json fetch_turn_ice_servers()
{
	const char *key_id = std::getenv("CHIAKI_TURN_KEY_ID");
	const char *api_token = std::getenv("CHIAKI_TURN_API_TOKEN");
	if(!key_id || !*key_id || !api_token || !*api_token)
		return json::array();

	static std::mutex cache_mutex;
	static json cached = json::array();
	static time_t cached_until = 0;
	std::lock_guard<std::mutex> lock(cache_mutex);
	time_t now = time(nullptr);
	if(!cached.empty() && now < cached_until)
		return cached;

	constexpr int ttl = 4 * 3600;
	httplib::Client cli("https://rtc.live.cloudflare.com");
	cli.set_connection_timeout(5, 0);
	cli.set_read_timeout(5, 0);
	httplib::Headers headers = {{"Authorization", std::string("Bearer ") + api_token}};
	auto res = cli.Post(("/v1/turn/keys/" + std::string(key_id) + "/credentials/generate-ice-servers").c_str(),
			headers, json{{"ttl", ttl}}.dump(), "application/json");
	if(!res || res->status < 200 || res->status >= 300)
	{
		CHIAKI_LOGW(bridge_log(), "webbridge: TURN credential fetch failed (%s)",
				res ? std::to_string(res->status).c_str() : "unreachable");
		return cached; // possibly stale-but-valid, else empty
	}
	json j = json::parse(res->body, nullptr, false);
	if(!j.is_object() || !j.contains("iceServers"))
	{
		CHIAKI_LOGW(bridge_log(), "webbridge: TURN credential response malformed");
		return cached;
	}
	json servers = j["iceServers"];
	if(servers.is_object()) // older API shape: single object
		servers = json::array({servers});
	cached = servers;
	cached_until = now + ttl - 300; // refresh well before expiry
	CHIAKI_LOGI(bridge_log(), "webbridge: minted TURN credentials (ttl %d s)", ttl);
	return cached;
}

static std::vector<IceServerEntry> ice_entries_from_json(const json &servers)
{
	std::vector<IceServerEntry> out;
	if(!servers.is_array())
		return out;
	for(const auto &s : servers)
	{
		if(!s.is_object())
			continue;
		IceServerEntry e;
		if(s.contains("urls"))
		{
			if(s["urls"].is_string())
				e.urls.push_back(s["urls"].get<std::string>());
			else if(s["urls"].is_array())
				for(const auto &u : s["urls"])
					if(u.is_string())
						e.urls.push_back(u.get<std::string>());
		}
		e.username = s.value("username", "");
		e.credential = s.value("credential", "");
		if(!e.urls.empty())
			out.push_back(std::move(e));
	}
	return out;
}

BridgeServer::BridgeServer(ServerOptions options_, Config &config_)
	: options(std::move(options_)), config(config_)
{
}

BridgeServer::~BridgeServer()
{
	stop();
}

void BridgeServer::ws_send_json(const std::shared_ptr<rtc::WebSocket> &ws, const json &j)
{
	if(!ws || !ws->isOpen())
		return;
	try
	{
		ws->send(j.dump());
	}
	catch(const std::exception &)
	{
	}
}

bool BridgeServer::reject_by_gate(const httplib::Request &req, httplib::Response &res) const
{
	const char *why = nullptr;
	int status = 403;
	if(req.get_header_value_count("Host") != 1
			|| !in_list(allowed_http_hosts, to_lower_ascii(req.get_header_value("Host"))))
		why = "Host";
	else if(req.get_header_value_count("Origin") > 1
			|| (req.has_header("Origin") && !in_list(allowed_origins, to_lower_ascii(req.get_header_value("Origin")))))
		why = "Origin";
	else if((req.method == "POST" || req.method == "PUT" || req.method == "PATCH" || req.method == "DELETE")
			&& !is_json_content_type(req.get_header_value("Content-Type")))
	{
		why = "Content-Type";
		status = 415;
	}
	if(!why)
		return false;
	CHIAKI_LOGW(bridge_log(), "webbridge: rejected HTTP %s %s (%s check)",
			log_safe(req.method, 10).c_str(), log_safe(req.path, 60).c_str(), why);
	res.status = status;
	res.set_content(json{{"error", std::string(why) + " not allowed"}}.dump(), "application/json");
	return true;
}

// libdatachannel's own relay-only keeps quiet about this machine's address, but still sends packets from it.
// Only one built with libdatachannel-libnice.patch has this name in it.
static bool relay_only_is_strict()
{
	return library_function("rtcStrictRelayPolicy") != nullptr;
}

bool BridgeServer::start()
{
	{
		const std::string token = web_token();
		if(token.size() < kMinWebTokenLength)
		{
			CHIAKI_LOGE(bridge_log(), "webbridge: CHIAKI_WEB_TOKEN is %s; set a random secret of at least %zu characters "
					"(environment or .env) before starting", token.empty() ? "not set" : "too short", kMinWebTokenLength);
			return false;
		}
		if(token.find_first_not_of("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_") != std::string::npos)
		{
			CHIAKI_LOGE(bridge_log(), "webbridge: CHIAKI_WEB_TOKEN may only contain A-Z a-z 0-9 - _ (use hex or base64url)");
			return false;
		}
	}

	for(const char *name : {"CHIAKI_ALLOW_WS_TRANSPORT", "CHIAKI_DEV_NO_TICKETS", "CHIAKI_FORCE_RELAY", "CHIAKI_REPORT_DS4"})
	{
		if(env_flag_value(name) == EnvFlag::Invalid)
		{
			CHIAKI_LOGE(bridge_log(), "webbridge: %s must be one of 1/true/yes/on or 0/false/no/off", name);
			return false;
		}
	}
	if(env_flag_on("CHIAKI_FORCE_RELAY") && !relay_only_is_strict())
	{
		CHIAKI_LOGE(bridge_log(), "webbridge: CHIAKI_FORCE_RELAY needs a libdatachannel built with "
				"libdatachannel-libnice.patch: this one would still show the player this machine's address");
		return false;
	}
	// Only the word "none" allows everything: an empty or mistyped list must
	// not open a button by accident.
	if(const char *v = std::getenv("CHIAKI_BLOCKED_BUTTONS"); v && *v)
	{
		const auto names = split_list(v);
		const bool none = names.size() == 1 && names[0] == "none";
		bool valid = !names.empty();
		blocked_buttons = 0;
		for(const auto &name : names)
		{
			blocked_buttons |= button_bit(name);
			valid = valid && (none || button_bit(name));
		}
		if(!valid)
		{
			CHIAKI_LOGE(bridge_log(), "webbridge: CHIAKI_BLOCKED_BUTTONS must be \"none\" or a comma-separated list of: %s "
					"(PS has its own switch and starts blocked)", button_list(kAllButtons).c_str());
			return false;
		}
	}
	CHIAKI_LOGI(bridge_log(), "webbridge: buttons blocked at the start: %s; PS blocked", button_list(blocked_buttons).c_str());
	{
		long deadman_ms = 0;
		if(!env_int_in_range("CHIAKI_DEADMAN_MS", 100, 2000, 300, deadman_ms))
		{
			CHIAKI_LOGE(bridge_log(), "webbridge: CHIAKI_DEADMAN_MS must be an integer from 100 to 2000");
			return false;
		}
	}

	{
		const char *pub = std::getenv("CHIAKI_TICKET_PUBKEY");
		const char *aud = std::getenv("CHIAKI_TICKET_AUD");
		const bool dev_no_tickets = env_flag_on("CHIAKI_DEV_NO_TICKETS");
		if(pub && *pub)
		{
			std::string error;
			tickets = TicketVerifier::create(pub, aud && *aud ? aud : "chiaki-webbridge", error);
			if(!tickets)
			{
				CHIAKI_LOGE(bridge_log(), "webbridge: %s", error.c_str());
				return false;
			}
			CHIAKI_LOGI(bridge_log(), "webbridge: session tickets required (audience \"%s\")",
					log_safe(tickets->audience(), 64).c_str());
		}
		else if(dev_no_tickets)
			CHIAKI_LOGW(bridge_log(), "webbridge: CHIAKI_DEV_NO_TICKETS is set: sessions start WITHOUT a gateway ticket "
					"(LAN tests only, never in production)");
		else
		{
			CHIAKI_LOGE(bridge_log(), "webbridge: CHIAKI_TICKET_PUBKEY is not set; refusing to start "
					"(CHIAKI_DEV_NO_TICKETS=1 disables tickets for LAN tests only)");
			return false;
		}
	}

	allowed_http_hosts = loopback_authorities(options.bind_address, options.http_port);
	allowed_origins.clear();
	for(const auto &h : allowed_http_hosts)
		allowed_origins.push_back("http://" + h);
	if(const char *extra = std::getenv("CHIAKI_ALLOWED_ORIGINS"))
		for(const auto &origin : split_list(extra))
			allowed_origins.push_back(origin);

	// best-effort; REST still works without it. Registered consoles get
	// direct unicast pings in case broadcast doesn't reach them.
	{
		std::vector<std::string> unicast;
		std::lock_guard<std::mutex> lock(config.mutex);
		for(const auto &c : config.consoles)
			unicast.push_back(c.host);
		discovery.start(unicast);
	}

	// --- signaling WebSocket
	try
	{
		rtc::WebSocketServerConfiguration wscfg;
		wscfg.port = options.ws_port;
		wscfg.bindAddress = options.bind_address;
		wscfg.connectionTimeout = std::chrono::milliseconds(10000);
		ws_server = std::make_unique<rtc::WebSocketServer>(wscfg);
		ws_server->onClient([this](std::shared_ptr<rtc::WebSocket> ws) { on_ws_client(ws); });
	}
	catch(const std::exception &e)
	{
		CHIAKI_LOGE(bridge_log(), "webbridge: failed to start signaling server on port %u: %s", options.ws_port, e.what());
		return false;
	}

	// --- HTTP: static frontend + REST
	http = std::make_unique<httplib::Server>();
	http->set_payload_max_length(32 * 1024);
	http->set_keep_alive_max_count(1);
	http->set_exception_handler([](const httplib::Request &, httplib::Response &res, std::exception_ptr) {
		res.status = 500;
		res.set_content("{\"error\":\"internal error\"}", "application/json");
	});
	http->set_pre_routing_handler([this](const httplib::Request &req, httplib::Response &res) {
		if(req.method == "POST" || req.method == "PUT" || req.method == "PATCH" || req.method == "DELETE"
				|| req.method == "PRI")
			return httplib::Server::HandlerResponse::Unhandled;
		return reject_by_gate(req, res) ? httplib::Server::HandlerResponse::Handled
				: httplib::Server::HandlerResponse::Unhandled;
	});
	// The app is tiny and iterated on constantly; stale JS on phones (Safari
	// caches hard) is far more expensive than re-fetching ~350 KB.
	http->set_post_routing_handler([](const httplib::Request &, httplib::Response &res) {
		res.set_header("Cache-Control", "no-store");
		res.set_header("X-Frame-Options", "DENY");
		res.set_header("Content-Security-Policy", "frame-ancestors 'none'");
		res.set_header("X-Content-Type-Options", "nosniff");
		res.set_header("Referrer-Policy", "no-referrer");
	});
	setup_rest();
	if(!http->set_mount_point("/", options.frontend_dir))
	{
		CHIAKI_LOGE(bridge_log(), "webbridge: frontend dir not found: %s", options.frontend_dir.c_str());
		return false;
	}
	if(!http->bind_to_port(options.bind_address, options.http_port))
	{
		CHIAKI_LOGE(bridge_log(), "webbridge: failed to bind HTTP on port %u", options.http_port);
		return false;
	}
	http_thread = std::thread([this] { http->listen_after_bind(); });

	CHIAKI_LOGI(bridge_log(), "webbridge: http on %s:%u, signaling ws on %s:%u, frontend: %s",
			options.bind_address.c_str(), options.http_port,
			options.bind_address.c_str(), options.ws_port,
			options.frontend_dir.c_str());
	return true;
}

void BridgeServer::stop()
{
	stop_stream(nullptr, "shutting down", false, true);
	if(http)
		http->stop();
	if(http_thread.joinable())
		http_thread.join();
	ws_server.reset();
	discovery.stop();
}

void BridgeServer::setup_rest()
{
	http->Get("/api/info", [this](const httplib::Request &, httplib::Response &res) {
		res.set_content(json{{"name", "chiaki-web"}, {"version", BRIDGE_VERSION}, {"wsPort", options.ws_port}}.dump(), "application/json");
	});

	http->Get("/api/hosts", [this](const httplib::Request &req, httplib::Response &res) {
		if(reject_unauthorized(req, res))
			return;
		json out = json::array();
		auto discovered = discovery.hosts();
		std::lock_guard<std::mutex> lock(config.mutex);
		for(const auto &d : discovered)
		{
			bool registered = false;
			for(const auto &c : config.consoles)
				if(c.host == d.host_addr)
					registered = true;
			out.push_back({
				{"host", d.host_addr},
				{"nickname", d.host_name},
				{"mac", d.host_id},
				{"ps5", d.ps5},
				{"state", d.ready ? "ready" : (d.standby ? "standby" : "unknown")},
				{"discovered", true},
				{"registered", registered},
				{"appName", d.app_name.empty() ? json(nullptr) : json(d.app_name)},
			});
		}
		for(const auto &c : config.consoles)
		{
			bool listed = false;
			for(const auto &j : out)
				if(j["host"] == c.host)
					listed = true;
			if(listed)
				continue;
			out.push_back({
				{"host", c.host},
				{"nickname", c.nickname},
				{"mac", ""},
				{"ps5", c.ps5},
				{"state", "unknown"},
				{"discovered", false},
				{"registered", true},
				{"appName", nullptr},
			});
		}
		res.set_content(out.dump(), "application/json");
	});

	http->Post("/api/wakeup", [this](const httplib::Request &req, httplib::Response &res) {
		if(reject_by_gate(req, res) || reject_unauthorized(req, res))
			return;
		json j = json::parse(req.body, nullptr, false);
		std::string host = j.is_object() ? j.value("host", "") : "";
		ConsoleConfig console;
		{
			std::lock_guard<std::mutex> lock(config.mutex);
			const ConsoleConfig *c = config.find_console(host);
			if(!c)
			{
				res.status = 404;
				res.set_content(json{{"error", "console not registered"}}.dump(), "application/json");
				return;
			}
			console = *c;
		}
		std::string key((const char *)console.regist_key.data(),
				strnlen((const char *)console.regist_key.data(), console.regist_key.size()));
		std::string error;
		if(!discovery.send_wakeup(host, key, console.ps5, error))
		{
			res.status = 500;
			res.set_content(json{{"error", error}}.dump(), "application/json");
			return;
		}
		res.status = 204;
	});

	http->Post("/api/register", [this](const httplib::Request &req, httplib::Response &res) {
		if(reject_by_gate(req, res) || reject_unauthorized(req, res))
			return;
		json j = json::parse(req.body, nullptr, false);
		if(!j.is_object() || !j.contains("host") || !j.contains("pin"))
		{
			res.status = 400;
			res.set_content(json{{"error", "host and pin required"}}.dump(), "application/json");
			return;
		}
		std::array<uint8_t, 8> account_id = config.psn_account_id;
		if(j.contains("psnAccountId") && j["psnAccountId"].is_string() && !j["psnAccountId"].get<std::string>().empty())
		{
			std::string b64 = j["psnAccountId"];
			size_t sz = account_id.size();
			if(chiaki_base64_decode(b64.c_str(), b64.size(), account_id.data(), &sz) != CHIAKI_ERR_SUCCESS || sz != account_id.size())
			{
				res.status = 400;
				res.set_content(json{{"error", "invalid psnAccountId (expect base64 of 8 bytes)"}}.dump(), "application/json");
				return;
			}
		}
		else if(!config.psn_account_id_set)
		{
			res.status = 400;
			res.set_content(json{{"error", "psnAccountId required (none stored yet)"}}.dump(), "application/json");
			return;
		}

		uint32_t pin = j["pin"].is_number() ? j["pin"].get<uint32_t>() : (uint32_t)strtoul(j["pin"].get<std::string>().c_str(), nullptr, 10);
		ConsoleConfig console;
		std::string error;
		if(!register_console(j.value("host", ""), j.value("ps5", true), pin, account_id, console, error))
		{
			res.status = 500;
			res.set_content(json{{"error", error}}.dump(), "application/json");
			return;
		}
		{
			// Not before: until then the old pairing stays, and with it whose it is.
			std::lock_guard<std::mutex> lock(config.mutex);
			config.psn_account_id = account_id;
			config.psn_account_id_set = true;
		}
		config.upsert_console(console);
		res.set_content(json{{"nickname", console.nickname}}.dump(), "application/json");
	});

	http->Get("/api/config", [this](const httplib::Request &req, httplib::Response &res) {
		if(reject_unauthorized(req, res))
			return;
		std::lock_guard<std::mutex> lock(config.mutex);
		res.set_content(config.sanitized().dump(), "application/json");
	});

	// The owner's controls. They are REST only: a player reaches the signaling
	// socket and the data channels, never this.
	http->Get("/api/buttons", [this](const httplib::Request &req, httplib::Response &res) {
		if(reject_unauthorized(req, res))
			return;
		std::lock_guard<std::mutex> lock(stream_mutex);
		res.set_content(buttons_state().dump(), "application/json");
	});

	http->Post("/api/buttons", [this](const httplib::Request &req, httplib::Response &res) {
		if(reject_by_gate(req, res) || reject_unauthorized(req, res))
			return;
		auto fail = [&res](int status, const char *error) {
			res.status = status;
			res.set_content(json{{"error", error}}.dump(), "application/json");
		};
		const json j = json::parse(req.body, nullptr, false);
		if(!j.is_object() || (!j.contains("blocked") && !j.contains("ps")))
			return fail(400, "blocked or ps required");
		// A mistyped field must not look like the button got blocked.
		for(const auto &item : j.items())
			if(item.key() != "blocked" && item.key() != "ps" && item.key() != "session")
				return fail(400, "unknown field");
		uint32_t blocked = 0;
		const auto list = j.find("blocked");
		if(list != j.end())
		{
			if(!list->is_array())
				return fail(400, "blocked must be a list of button names");
			for(const auto &name : *list)
			{
				const uint32_t bit = name.is_string() ? button_bit(name.get<std::string>()) : 0;
				if(!bit)
					return fail(400, "unknown button name");
				blocked |= bit;
			}
		}
		const auto ps = j.find("ps");
		if(ps != j.end() && !ps->is_boolean())
			return fail(400, "ps must be true or false");

		std::shared_ptr<Stream> s;
		std::string now_blocked;
		bool ps_on = false;
		{
			std::lock_guard<std::mutex> lock(stream_mutex);
			s = stream;
			// Switching PS on names the session it is for, so a click meant for one
			// player cannot reach the next one. Switching it off always works.
			if(ps != j.end() && ps->get<bool>())
			{
				const auto id = j.find("session");
				if(!s || id == j.end() || !id->is_number_unsigned() || id->get<uint64_t>() != s->id)
					return fail(409, "not the running session");
			}
			if(list != j.end())
				blocked_buttons = blocked;
			if(s)
			{
				if(ps != j.end())
					s->ps_allowed = ps->get<bool>();
				ps_on = s->ps_allowed;
				s->source->set_allowed_buttons(allowed_buttons(*s));
			}
			now_blocked = button_list(blocked_buttons);
			res.set_content(buttons_state().dump(), "application/json");
		}
		// Both can wait for somebody else, and the next call must not wait with them.
		if(s)
			send_allowed_buttons(*s);
		CHIAKI_LOGI(bridge_log(), "webbridge: owner set the buttons: blocked %s; PS %s", now_blocked.c_str(),
				ps_on ? "ALLOWED until this session ends" : "blocked");
	});

	http->Post("/api/stop", [this](const httplib::Request &req, httplib::Response &res) {
		if(reject_by_gate(req, res) || reject_unauthorized(req, res))
			return;
		stop_stream(nullptr, "stopped by the owner", false, true);
		res.status = 204;
	});

	http->Post("/api/watch", [this](const httplib::Request &req, httplib::Response &res) {
		if(reject_by_gate(req, res) || reject_unauthorized(req, res))
			return;
		handle_watch(req, res);
	});
}

// The game for everybody who watches, through Cloudflare's SFU (PROTOCOL.md).
// It waits for the network, so never with a lock of ours held.
void BridgeServer::handle_watch(const httplib::Request &req, httplib::Response &res)
{
	auto fail = [&res](int status, const char *error) {
		res.status = status;
		res.set_content(json{{"error", error}}.dump(), "application/json");
	};
	const json j = json::parse(req.body, nullptr, false);
	const auto on = j.find("on"), answer = j.find("answer");
	const bool has_on = j.is_object() && on != j.end() && on->is_boolean();
	if(!j.is_object() || j.size() != 1 || (!has_on && (answer == j.end() || !answer->is_string())))
		return fail(400, "on (true or false) or answer required");

	std::shared_ptr<Stream> s;
	{
		std::lock_guard<std::mutex> lock(stream_mutex);
		s = stream;
	}
	if(has_on && !on->get<bool>())
	{
		std::shared_ptr<Broadcast> old;
		if(s && s->swap_broadcast(old) && old)
			old->close();
		res.status = 204;
		return;
	}
	if(!s)
		return fail(409, "no game is running");
	if(has_on)
	{
		const auto next = std::make_shared<Broadcast>(s->hevc, [source = std::weak_ptr<Source>(s->source)] {
			if(auto src = source.lock())
				src->request_idr_for_viewers();
		});
		auto old = next;
		if(!s->swap_broadcast(old))
			return fail(409, "no game is running");
		if(old)
			old->close();
		try
		{
			const auto offer = next->offer();
			res.set_content(json{{"sdp", offer.sdp}, {"video", offer.video_mid}, {"audio", offer.audio_mid}}.dump(), "application/json");
		}
		catch(const std::exception &e)
		{
			CHIAKI_LOGE(bridge_log(), "webbridge: watching: no offer: %s", e.what());
			next->close();
			fail(500, "no offer");
		}
		return;
	}
	std::shared_ptr<Broadcast> b;
	{
		std::lock_guard<std::mutex> lock(s->broadcast_mutex);
		b = s->broadcast;
	}
	if(!b)
		return fail(409, "nothing was offered");
	try
	{
		if(!b->answer(answer->get<std::string>()))
			return fail(504, "no connection");
		res.status = 204;
	}
	catch(const std::exception &e)
	{
		CHIAKI_LOGW(bridge_log(), "webbridge: watching: answer refused: %s", log_safe(e.what(), 200).c_str());
		fail(400, "not an answer to the offer");
	}
}

void BridgeServer::Stream::end()
{
	std::vector<std::shared_ptr<Seat>> left;
	{
		std::lock_guard<std::mutex> lock(seats_mutex);
		seats_ended = true;
		left.swap(seats);
	}
	for(const auto &seat : left)
		ws_send_json(seat->ws, {{"type", "quit"}, {"reason", "game over"}, {"error", false}});
	if(source)
		source->stop();
	if(auto t = get_transport())
		t->close();
	for(const auto &seat : left)
		seat->transport->close();
	std::shared_ptr<Broadcast> b;
	{
		std::lock_guard<std::mutex> lock(broadcast_mutex);
		ended = true;
		b.swap(broadcast);
	}
	if(b)
		b->close();
}

std::shared_ptr<BridgeServer::Seat> BridgeServer::Stream::find_seat(const std::shared_ptr<rtc::WebSocket> &seat_ws)
{
	std::lock_guard<std::mutex> lock(seats_mutex);
	for(const auto &seat : seats)
		if(seat->ws == seat_ws)
			return seat;
	return nullptr;
}

const char *BridgeServer::Stream::add_seat(const std::shared_ptr<Seat> &seat)
{
	std::lock_guard<std::mutex> lock(seats_mutex);
	if(seats_ended)
		return "no game";
	for(const auto &other : seats)
		if(other->number == seat->number)
			return "seat taken";
	{
		std::lock_guard<std::mutex> alock(audio_mutex);
		if(audio_rate)
			seat->transport->set_audio_params(audio_rate, audio_channels, audio_spf);
	}
	seats.push_back(seat);
	return nullptr;
}

void BridgeServer::Stream::end_seat(const std::shared_ptr<Seat> &seat, const std::string &reason, bool error)
{
	{
		std::lock_guard<std::mutex> lock(seats_mutex);
		const auto it = std::find(seats.begin(), seats.end(), seat);
		if(it == seats.end())
			return;
		seats.erase(it);
	}
	CHIAKI_LOGI(bridge_log(), "webbridge: player %d is gone: %s", seat->number, reason.c_str());
	ws_send_json(seat->ws, {{"type", "quit"}, {"reason", reason}, {"error", error}});
	// close() can block on pc teardown; this may be a libdatachannel callback thread
	std::thread([seat]() { seat->transport->close(); }).detach();
}

uint32_t BridgeServer::allowed_buttons(const Stream &s) const
{
	return (kAllButtons & ~blocked_buttons) | (s.ps_allowed ? CHIAKI_CONTROLLER_BUTTON_PS : 0);
}

json BridgeServer::buttons_state() const
{
	using namespace std::chrono;
	return {
		{"buttons", button_names(kAllButtons)},
		{"blocked", button_names(blocked_buttons)},
		{"ps", stream && stream->ps_allowed},
		{"session", stream ? json(stream->id) : json(nullptr)},
		{"seconds", stream ? json(duration_cast<seconds>(steady_clock::now() - stream->started).count()) : json(nullptr)},
	};
}

// Tells the pages which buttons work. Never with stream_mutex held: if the socket
// is closing, sending waits for a lock that libdatachannel holds while it runs
// our onClosed, and that one waits for stream_mutex.
void BridgeServer::send_allowed_buttons(Stream &s)
{
	std::lock_guard<std::mutex> order(buttons_mutex); // the last message has the newest state
	uint32_t allowed;
	{
		std::lock_guard<std::mutex> lock(stream_mutex);
		allowed = allowed_buttons(s);
	}
	ws_send_json(s.ws, {{"type", "buttons"}, {"allowed", allowed}});
	std::vector<std::shared_ptr<rtc::WebSocket>> others;
	s.for_seats([&](const Seat &seat) { others.push_back(seat.ws); });
	for(const auto &ws : others)
		ws_send_json(ws, {{"type", "buttons"}, {"allowed", allowed & ~(uint32_t)CHIAKI_CONTROLLER_BUTTON_PS}});
}

void BridgeServer::on_ws_client(std::shared_ptr<rtc::WebSocket> ws)
{
	{
		std::lock_guard<std::mutex> lock(clients_mutex);
		if(clients.size() >= kMaxSignalingSockets)
		{
			CHIAKI_LOGW(bridge_log(), "webbridge: refusing signaling socket: %zu open", clients.size());
			ws->close();
			return;
		}
		clients.push_back(ws);
	}
	CHIAKI_LOGI(bridge_log(), "webbridge: signaling client connected");

	enum : int { kUndecided = 0, kAllowed = 1, kRejected = 2 };
	auto verdict = std::make_shared<std::atomic<int>>(kUndecided);
	auto decide = [this, verdict](const std::shared_ptr<rtc::WebSocket> &ws) {
		int expected = kUndecided;
		const auto headers = ws->requestHeaders();
		const auto origin = headers.find("Origin");
		const char *why = nullptr;
		if(headers.count("Host") != 1)
			why = "Host";
		else if(headers.count("Origin") > 1
				|| (origin != headers.end() && !in_list(allowed_origins, to_lower_ascii(trim_ascii(origin->second)))))
			why = "Origin";
		{
			std::lock_guard<std::mutex> lock(clients_mutex);
			if(!why && allowed_clients >= kMaxSignalingClients)
				why = "client limit";
			if(!verdict->compare_exchange_strong(expected, why ? kRejected : kAllowed))
				return;
			if(!why)
				allowed_clients++;
		}
		if(why)
		{
			CHIAKI_LOGW(bridge_log(), "webbridge: rejected signaling connection (%s check)", why);
			ws->close();
		}
	};
	auto weak = std::weak_ptr<rtc::WebSocket>(ws);
	ws->onOpen([weak, decide]() {
		if(auto ws = weak.lock())
			decide(ws);
	});
	ws->onMessage([this, weak, verdict, decide](rtc::message_variant msg) {
		auto ws = weak.lock();
		if(!ws)
			return;
		if(verdict->load() == kUndecided)
			decide(ws);
		if(verdict->load() != kAllowed)
			return;
		if(std::holds_alternative<rtc::binary>(msg))
		{
			// ws transport upstream data (mic PCM; discarded by the source)
			const auto &b = std::get<rtc::binary>(msg);
			if(b.size() > kMaxSignalingMessageBytes)
				return;
			handle_ws_binary(ws, reinterpret_cast<const uint8_t *>(b.data()), b.size());
			return;
		}
		const auto &text = std::get<std::string>(msg);
		if(text.size() > kMaxSignalingMessageBytes)
		{
			CHIAKI_LOGW(bridge_log(), "webbridge: dropped oversized signaling message (%zu bytes)", text.size());
			return;
		}
		try
		{
			handle_ws_message(ws, text);
		}
		catch(const std::exception &e)
		{
			CHIAKI_LOGE(bridge_log(), "webbridge: signaling handler error: %s", e.what());
		}
	});
	ws->onClosed([this, weak, verdict]() {
		auto ws = weak.lock();
		{
			std::lock_guard<std::mutex> lock(clients_mutex);
			clients.erase(std::remove(clients.begin(), clients.end(), ws), clients.end());
			if(verdict->exchange(kRejected) == kAllowed && allowed_clients > 0)
				allowed_clients--;
		}
		std::shared_ptr<Stream> s, others;
		{
			std::lock_guard<std::mutex> lock(stream_mutex);
			if(stream && stream->ws == ws)
			{
				s = stream;
				s->source->set_allowed_buttons(0); // the teardown takes a moment
				stream.reset();
			}
			else
				others = stream;
		}
		if(others)
			if(const auto seat = others->find_seat(ws))
				others->end_seat(seat, "disconnected", false);
		if(s)
		{
			CHIAKI_LOGI(bridge_log(), "webbridge: streaming client disconnected, stopping session");
			// this is a libdatachannel callback thread; teardown elsewhere
			std::thread([s]() { s->end(); }).detach();
		}
	});
}

void BridgeServer::handle_ws_message(std::shared_ptr<rtc::WebSocket> ws, const std::string &msg)
{
	json j = json::parse(msg, nullptr, false);
	if(!j.is_object())
		return;
	const std::string type = j.value("type", "");

	// "t"-keyed messages are browser input riding the signaling socket
	// (ws transport mode) — distinct namespace from "type"-keyed signaling.
	if(type.empty() && j.contains("t"))
	{
		std::shared_ptr<Stream> s;
		{
			std::lock_guard<std::mutex> lock(stream_mutex);
			s = stream;
		}
		if(s && s->ws == ws && s->source)
			s->source->handle_input(msg);
		return;
	}

	if(type == "start" || type == "join")
	{
		auto tok = j.find("token");
		const std::string given = tok != j.end() && tok->is_string() ? tok->get<std::string>() : std::string();
		if(!token_equals(given, web_token()))
		{
			CHIAKI_LOGW(bridge_log(), "webbridge: rejected unauthorized %s", type.c_str());
			ws_send_json(ws, {{"type", "quit"}, {"reason", "unauthorized"}, {"error", true}});
			return;
		}
		if(tickets)
		{
			auto tk = j.find("ticket");
			const std::string ticket = tk != j.end() && tk->is_string() ? tk->get<std::string>() : std::string();
			std::string reason;
			const auto claims = tickets->verify_and_consume(ticket, reason);
			if(!claims)
			{
				CHIAKI_LOGW(bridge_log(), "webbridge: rejected %s: ticket %s", type.c_str(), reason.c_str());
				ws_send_json(ws, {{"type", "quit"}, {"reason", "unauthorized"}, {"error", true}});
				return;
			}
			CHIAKI_LOGI(bridge_log(), "webbridge: %s authorized by ticket for Discord user %s", type.c_str(), claims->sub.c_str());
		}
		if(type == "join")
			join_stream(ws, j);
		else
			start_stream(ws, j);
	}
	else if(type == "answer" || type == "candidate")
	{
		std::shared_ptr<Stream> s;
		{
			std::lock_guard<std::mutex> lock(stream_mutex);
			s = stream;
		}
		if(s && s->ws == ws)
		{
			if(auto t = s->get_transport())
				t->handle_signal(j);
		}
		else if(const auto seat = s ? s->find_seat(ws) : nullptr)
			seat->transport->handle_signal(j);
	}
	else if(type == "switchTransport" || type == "stop")
	{
		std::shared_ptr<Stream> s;
		{
			std::lock_guard<std::mutex> lock(stream_mutex);
			s = stream;
		}
		const bool stop = type == "stop";
		if(const auto seat = s ? s->find_seat(ws) : nullptr)
			s->end_seat(seat, stop ? "stopped" : "ws transport disabled", !stop);
		else if(stop)
			stop_stream(ws, "stopped", false, true);
		else
			switch_transport(ws, j);
	}
	else if(type == "clientlog")
	{
		auto m = j.find("msg");
		if(m != j.end() && m->is_string())
			CHIAKI_LOGI(bridge_log(), "webbridge[client]: %s", log_safe(m->get<std::string>(), 300).c_str());
	}
}

void BridgeServer::start_stream(std::shared_ptr<rtc::WebSocket> ws, const json &msg)
{
	std::lock_guard<std::mutex> lock(stream_mutex);
	if(stream)
	{
		ws_send_json(ws, {{"type", "quit"}, {"reason", "busy"}, {"error", true}});
		return;
	}

	StreamProfile profile;
	const std::string res = msg.value("resolution", "720p");
	if(res == "360p") { profile.width = 640; profile.height = 360; }
	else if(res == "540p") { profile.width = 960; profile.height = 540; }
	else if(res == "1080p") { profile.width = 1920; profile.height = 1080; }
	else { profile.width = 1280; profile.height = 720; }
	profile.fps = msg.value("fps", 60) == 30 ? 30 : 60;
	profile.hevc = msg.value("codec", "h264") == "hevc";
	profile.bitrate = msg.value("bitrate", 0);

	auto s = std::make_shared<Stream>();
	s->ws = ws;
	s->id = ++last_stream_id;

	bool demo = msg.value("demo", false);
	if(demo)
	{
#ifdef CHIAKI_WEBBRIDGE_DEMO
		profile.hevc = false; // demo encodes H.264
		s->source = std::make_shared<DemoSource>(profile);
#else
		ws_send_json(ws, {{"type", "quit"}, {"reason", "demo mode is not built in"}, {"error", true}});
		return;
#endif
	}
	else
	{
		const std::string host = msg.value("host", "");
		ConsoleConfig console;
		{
			std::lock_guard<std::mutex> clock(config.mutex);
			const ConsoleConfig *c = config.find_console(host);
			if(!c)
			{
				ws_send_json(ws, {{"type", "quit"}, {"reason", "console not registered"}, {"error", true}});
				return;
			}
			console = *c;
		}
		if(!host.empty())
			console.host = host;
		s->source = std::make_shared<ChiakiSource>(console, profile, config.psn_account_id, allowed_buttons(*s));
		CHIAKI_LOGI(bridge_log(), "webbridge: buttons blocked: %s; PS blocked", button_list(blocked_buttons).c_str());
	}

	auto weak_ws = std::weak_ptr<rtc::WebSocket>(ws);
	std::weak_ptr<Stream> weak_stream = s;

	const bool use_webrtc = msg.value("transport", "webrtc") != "ws";
	if(!use_webrtc && !ws_transport_allowed())
	{
		ws_send_json(ws, {{"type", "quit"}, {"reason", "ws transport disabled"}, {"error", true}});
		return;
	}
	relay_set_least_window(profile.kbps());
	if(use_webrtc)
	{
		// TURN relay (if configured) as the middle fallback tier: browsers
		// get the full server list; the Relay filters what libjuice can use.
		json ice_servers = msg.contains("iceServers") ? msg["iceServers"] : fetch_turn_ice_servers();
		if(!ice_servers.empty())
			ws_send_json(ws, {{"type", "iceServers"}, {"iceServers", ice_servers}});
		s->transport = std::make_shared<Relay>(make_transport_callbacks(ws, weak_stream, true),
				ice_entries_from_json(ice_servers), msg.value("direct", false));
	}
	else
	{
		s->transport = std::make_shared<WsTransport>(make_transport_callbacks(ws, weak_stream, false));
	}

	s->hevc = profile.hevc;

	SourceSink sink;
	sink.video_frame = [weak_stream](const uint8_t *buf, size_t size, bool key) {
		if(auto s = weak_stream.lock())
		{
			if(auto t = s->get_transport())
				t->send_video(buf, size, key);
			s->for_seats([&](const Seat &seat) { seat.transport->send_video(buf, size, key); });
			std::lock_guard<std::mutex> lock(s->broadcast_mutex);
			if(s->broadcast)
				s->broadcast->send_video(buf, size);
		}
	};
	sink.audio_header = [weak_stream](unsigned rate, unsigned ch, unsigned spf) {
		if(auto s = weak_stream.lock())
		{
			{
				std::lock_guard<std::mutex> lock(s->audio_mutex);
				s->audio_rate = rate;
				s->audio_channels = ch;
				s->audio_spf = spf;
			}
			if(auto t = s->get_transport())
				t->set_audio_params(rate, ch, spf);
			s->for_seats([&](const Seat &seat) { seat.transport->set_audio_params(rate, ch, spf); });
		}
	};
	sink.audio_frame = [weak_stream](const uint8_t *buf, size_t size) {
		if(auto s = weak_stream.lock())
		{
			if(auto t = s->get_transport())
				t->send_audio(buf, size);
			s->for_seats([&](const Seat &seat) { seat.transport->send_audio(buf, size); });
			std::lock_guard<std::mutex> lock(s->broadcast_mutex);
			if(s->broadcast)
				s->broadcast->send_audio(buf, size);
		}
	};
	sink.event = [weak_stream](const std::string &json_msg) {
		if(auto s = weak_stream.lock())
			if(auto t = s->get_transport())
				t->send_input_json(json_msg);
	};
	sink.quit = [this, weak_ws](const std::string &reason, bool error) {
		// runs on the chiaki session thread; stop_stream joins that thread,
		// so it must run elsewhere
		std::thread([this, weak_ws, reason, error]() {
			if(auto ws = weak_ws.lock())
				stop_stream(ws, reason, error, true);
		}).detach();
	};

	s->info = {
		{"type", "streamInfo"},
		{"codec", profile.hevc ? "hevc" : "h264"},
		{"width", profile.width},
		{"height", profile.height},
		{"fps", profile.fps},
		{"pad", true},
	};
	ws_send_json(ws, s->info);
	ws_send_json(ws, {{"type", "buttons"}, {"allowed", allowed_buttons(*s)}});

	std::string error;
	if(!s->source->start(sink, error))
	{
		ws_send_json(ws, {{"type", "quit"}, {"reason", error}, {"error", true}});
		return;
	}
	ws_send_json(ws, {{"type", "status"}, {"state", "connecting"}});
	s->transport->setup(); // webrtc: emits the offer; ws: announces connected
	stream = s;
}

// {"type":"join","seat":2|3|4}: somebody else plays along in the running game.
// The page gets the same messages as after "start".
void BridgeServer::join_stream(std::shared_ptr<rtc::WebSocket> ws, const json &msg)
{
	auto refuse = [&ws](const char *reason) {
		ws_send_json(ws, {{"type", "quit"}, {"reason", reason}, {"error", true}});
	};
	const auto n = msg.find("seat");
	const int64_t number = n != msg.end() && n->is_number_integer() ? n->get<int64_t>() : 0;
	if(number < 2 || number > 4)
		return refuse("no such seat");
	std::shared_ptr<Stream> s;
	{
		std::lock_guard<std::mutex> lock(stream_mutex);
		s = stream;
	}
	if(!s)
		return refuse("no game");
	if(s->ws == ws || s->find_seat(ws))
		return refuse("busy");

	const json ice_servers = msg.contains("iceServers") ? msg["iceServers"] : fetch_turn_ice_servers();
	const auto seat = std::make_shared<Seat>(Seat{(int)number, ws, nullptr});
	std::weak_ptr<Seat> weak_seat = seat;
	std::weak_ptr<Stream> weak_stream = s;
	std::weak_ptr<Source> weak_source = s->source;
	// Without the stream, so that nothing in there can reach the console.
	Transport::Callbacks cbs = make_transport_callbacks(ws, {}, false);
	cbs.input_json = [weak_source, send = cbs.signal_out, budget = std::make_shared<InputBudget>()](const std::string &in) {
		if(in.size() > kMaxInputMessageBytes || !budget->take())
			return;
		const auto j = nlohmann::ordered_json::parse(in, nullptr, false);
		const auto t = j.is_object() ? j.find("t") : j.end();
		if(t == j.end())
			return;
		if(*t == "cs")
			send("{\"type\":\"pad\",\"state\":" + j.dump() + "}");
		else if(*t == "idr")
			if(const auto source = weak_source.lock())
				source->request_idr_for_seats();
	};
	// Runs inside send_video, with seats_mutex held.
	cbs.need_idr = [weak_source]() {
		if(const auto source = weak_source.lock())
			source->request_idr_for_seats();
	};
	cbs.closed = [weak_stream, weak_seat]() {
		// this is a libdatachannel callback thread; what it lets go of last is destroyed elsewhere
		std::thread([weak_stream, weak_seat]() {
			const auto s = weak_stream.lock();
			const auto seat = weak_seat.lock();
			if(s && seat)
				s->end_seat(seat, "peer connection closed", false);
		}).detach();
	};
	seat->transport = std::make_shared<Relay>(cbs, ice_entries_from_json(ice_servers), msg.value("direct", false));
	{
		std::lock_guard<std::mutex> order(buttons_mutex); // a change of the buttons waits until the page knows the old ones
		if(const char *why = s->add_seat(seat))
			return refuse(why);
		CHIAKI_LOGI(bridge_log(), "webbridge: player %d joins", seat->number);
		if(!ice_servers.empty())
			ws_send_json(ws, {{"type", "iceServers"}, {"iceServers", ice_servers}});
		ws_send_json(ws, s->info);
		uint32_t allowed;
		{
			std::lock_guard<std::mutex> lock(stream_mutex);
			allowed = allowed_buttons(*s) & ~(uint32_t)CHIAKI_CONTROLLER_BUTTON_PS;
		}
		ws_send_json(ws, {{"type", "buttons"}, {"allowed", allowed}});
		ws_send_json(ws, {{"type", "status"}, {"state", "connecting"}});
	}
	// Looking up the relay's address can take seconds, and this thread serves every signaling socket.
	std::thread([s, seat]() {
		try
		{
			seat->transport->setup();
		}
		catch(const std::exception &e)
		{
			CHIAKI_LOGE(bridge_log(), "webbridge: no connection for player %d: %s", seat->number, e.what());
			s->end_seat(seat, "peer connection closed", false);
		}
	}).detach();
	if(!ws->isOpen()) // it closed before it had the seat, so nobody else ends it
		s->end_seat(seat, "disconnected", false);
}

Transport::Callbacks BridgeServer::make_transport_callbacks(const std::shared_ptr<rtc::WebSocket> &ws,
		const std::weak_ptr<Stream> &weak_stream, bool webrtc)
{
	auto weak_ws = std::weak_ptr<rtc::WebSocket>(ws);
	Transport::Callbacks cbs;
	cbs.signal_out = [weak_ws](const std::string &out) {
		if(auto ws = weak_ws.lock())
		{
			try
			{
				ws->send(out);
			}
			catch(const std::exception &)
			{
			}
		}
	};
	cbs.binary_out = [weak_ws](const uint8_t *buf, size_t size) -> bool {
		auto ws = weak_ws.lock();
		if(!ws || !ws->isOpen())
			return false;
		try
		{
			ws->send(reinterpret_cast<const std::byte *>(buf), size);
			return true;
		}
		catch(const std::exception &)
		{
			return false;
		}
	};
	cbs.buffered_amount = [weak_ws]() -> size_t {
		if(auto ws = weak_ws.lock())
			return ws->bufferedAmount();
		return SIZE_MAX; // socket gone: behave as saturated
	};
	cbs.input_json = [weak_stream](const std::string &in) {
		if(auto s = weak_stream.lock())
			if(s->source)
				s->source->handle_input(in);
	};
	cbs.mic_pcm = [weak_stream](const uint8_t *buf, size_t size) {
		if(auto s = weak_stream.lock())
			if(s->source)
				s->source->handle_mic_pcm(buf, size);
	};
	cbs.need_idr = [weak_stream]() {
		if(auto s = weak_stream.lock())
			if(s->source)
				s->source->request_idr();
	};
	if(webrtc)
	{
		cbs.closed = [this, weak_ws, weak_stream]() {
			// The pc failed/closed on its own. Give the browser a grace
			// window to switch to the ws fallback transport before killing
			// the (expensive to re-establish) console session. Runs detached:
			// this is a libdatachannel callback thread.
			std::thread([this, weak_ws, weak_stream]() {
				std::this_thread::sleep_for(std::chrono::seconds(8));
				// The browser closes its pc as it switches, so this can have
				// started after the swap: only what carries the stream now counts.
				auto s = weak_stream.lock();
				if(!s || std::dynamic_pointer_cast<WsTransport>(s->get_transport()))
					return;
				if(auto ws = weak_ws.lock())
					stop_stream(ws, "peer connection closed", false, true);
			}).detach();
		};
	}
	return cbs;
}

// {"type":"switchTransport","transport":"ws"} — mid-session fallback: the
// browser gave up on WebRTC (or wants to change transports); swap the media
// path while the chiaki session keeps running, then request a keyframe so
// the fresh decoder can sync (the source prepends cached SPS/PPS to it).
void BridgeServer::switch_transport(std::shared_ptr<rtc::WebSocket> ws, const json &msg)
{
	if(msg.value("transport", "") != "ws")
		return;
	if(!ws_transport_allowed())
	{
		CHIAKI_LOGW(bridge_log(), "webbridge: switchTransport refused: ws transport disabled (CHIAKI_ALLOW_WS_TRANSPORT)");
		stop_stream(ws, "ws transport disabled", true, true);
		return;
	}
	std::shared_ptr<Stream> s;
	{
		std::lock_guard<std::mutex> lock(stream_mutex);
		s = stream;
	}
	if(!s || s->ws != ws)
		return;

	CHIAKI_LOGI(bridge_log(), "webbridge: switching transport to ws (client request)");
	std::weak_ptr<Stream> weak_stream = s;
	auto t = std::make_shared<WsTransport>(make_transport_callbacks(ws, weak_stream, false));
	{
		std::lock_guard<std::mutex> lock(s->audio_mutex);
		if(s->audio_rate)
			t->set_audio_params(s->audio_rate, s->audio_channels, s->audio_spf);
	}
	std::shared_ptr<Transport> old;
	{
		std::lock_guard<std::mutex> lock(s->transport_mutex);
		old = s->transport;
		s->transport = t;
	}
	t->setup();
	if(old)
	{
		// close() can block on pc teardown; this may be a ws callback thread
		std::thread([old]() { old->close(); }).detach();
	}
	if(s->source)
		s->source->request_idr_later();
}

void BridgeServer::handle_ws_binary(std::shared_ptr<rtc::WebSocket> ws, const uint8_t *data, size_t size)
{
	std::shared_ptr<Stream> s;
	{
		std::lock_guard<std::mutex> lock(stream_mutex);
		s = stream;
	}
	if(s && s->ws == ws)
		if(auto t = s->get_transport())
			t->handle_ws_binary(data, size);
}

void BridgeServer::stop_stream(const std::shared_ptr<rtc::WebSocket> &ws, const std::string &reason, bool error, bool notify)
{
	std::shared_ptr<Stream> s;
	{
		std::lock_guard<std::mutex> lock(stream_mutex);
		if(!stream)
			return;
		if(ws && stream->ws != ws)
			return;
		s = stream;
		s->source->set_allowed_buttons(0); // the teardown takes a moment: nothing of the player's passes any more
		stream.reset();
	}
	CHIAKI_LOGI(bridge_log(), "webbridge: stopping stream: %s", reason.c_str());
	s->end();
	if(notify)
		ws_send_json(s->ws, {{"type", "quit"}, {"reason", reason}, {"error", error}});
}
