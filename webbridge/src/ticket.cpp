// SPDX-License-Identifier: LicenseRef-AGPL-3.0-only-OpenSSL

#include "ticket.hpp"

#include <nlohmann/json.hpp>

#include <openssl/evp.h>

#include <algorithm>
#include <ctime>
#include <iterator>
#include <vector>

using nlohmann::json;

namespace
{

constexpr size_t kMaxTicketBytes = 1024;
constexpr int64_t kMaxLifetimeSec = 60;
constexpr int64_t kClockSkewSec = 10;
constexpr int64_t kMaxSaneTime = int64_t(1) << 40;
constexpr size_t kMaxSeenNonces = 4096;
constexpr auto kNonceRetention = std::chrono::minutes(10);
constexpr const char *kSigningPrefix = "chiaki-ticket-v1.";

int b64url_value(char c)
{
	if(c >= 'A' && c <= 'Z')
		return c - 'A';
	if(c >= 'a' && c <= 'z')
		return c - 'a' + 26;
	if(c >= '0' && c <= '9')
		return c - '0' + 52;
	if(c == '-')
		return 62;
	if(c == '_')
		return 63;
	return -1;
}

bool b64url_decode(const std::string &in, std::vector<uint8_t> &out)
{
	out.clear();
	if(in.size() % 4 == 1)
		return false;
	uint32_t acc = 0;
	int bits = 0;
	for(char c : in)
	{
		const int v = b64url_value(c);
		if(v < 0)
			return false;
		acc = (acc << 6) | (uint32_t)v;
		bits += 6;
		if(bits >= 8)
		{
			bits -= 8;
			out.push_back((uint8_t)((acc >> bits) & 0xff));
		}
	}
	return (acc & ((1u << bits) - 1)) == 0;
}

int hex_value(char c)
{
	if(c >= '0' && c <= '9')
		return c - '0';
	if(c >= 'a' && c <= 'f')
		return c - 'a' + 10;
	if(c >= 'A' && c <= 'F')
		return c - 'A' + 10;
	return -1;
}

bool hex_decode32(const std::string &s, std::array<uint8_t, 32> &out)
{
	if(s.size() != 64)
		return false;
	for(size_t i = 0; i < out.size(); i++)
	{
		const int hi = hex_value(s[i * 2]), lo = hex_value(s[i * 2 + 1]);
		if(hi < 0 || lo < 0)
			return false;
		out[i] = (uint8_t)((hi << 4) | lo);
	}
	return true;
}

bool all_of_class(const std::string &s, size_t min_len, size_t max_len, bool (*ok)(char))
{
	if(s.size() < min_len || s.size() > max_len)
		return false;
	for(char c : s)
		if(!ok(c))
			return false;
	return true;
}

bool is_digit(char c)
{
	return c >= '0' && c <= '9';
}

bool is_b64url_char(char c)
{
	return b64url_value(c) >= 0;
}

bool ed25519_verify(const std::array<uint8_t, 32> &key, const std::string &msg, const std::vector<uint8_t> &sig)
{
	if(sig.size() != 64)
		return false;
	EVP_PKEY *pkey = EVP_PKEY_new_raw_public_key(EVP_PKEY_ED25519, nullptr, key.data(), key.size());
	if(!pkey)
		return false;
	EVP_MD_CTX *ctx = EVP_MD_CTX_new();
	const bool ok = ctx
		&& EVP_DigestVerifyInit(ctx, nullptr, nullptr, nullptr, pkey) == 1
		&& EVP_DigestVerify(ctx, sig.data(), sig.size(), reinterpret_cast<const unsigned char *>(msg.data()), msg.size()) == 1;
	EVP_MD_CTX_free(ctx);
	EVP_PKEY_free(pkey);
	return ok;
}

bool read_string(const json &j, const char *key, std::string &out)
{
	const auto it = j.find(key);
	if(it == j.end() || !it->is_string())
		return false;
	out = it->get<std::string>();
	return true;
}

bool read_time(const json &j, const char *key, int64_t &out)
{
	const auto it = j.find(key);
	if(it == j.end() || !it->is_number_unsigned())
		return false;
	const uint64_t v = it->get<uint64_t>();
	if(v == 0 || v >= (uint64_t)kMaxSaneTime)
		return false;
	out = (int64_t)v;
	return true;
}

}

std::unique_ptr<TicketVerifier> TicketVerifier::create(const std::string &public_key, const std::string &audience,
		std::string &error)
{
	std::unique_ptr<TicketVerifier> v(new TicketVerifier());
	std::vector<uint8_t> raw;
	if(public_key.size() == 43 && b64url_decode(public_key, raw) && raw.size() == v->key.size())
		std::copy(raw.begin(), raw.end(), v->key.begin());
	else if(!hex_decode32(public_key, v->key))
	{
		error = "CHIAKI_TICKET_PUBKEY must be a raw 32-byte Ed25519 public key (64 hex or 43 base64url characters)";
		return nullptr;
	}
	EVP_PKEY *pkey = EVP_PKEY_new_raw_public_key(EVP_PKEY_ED25519, nullptr, v->key.data(), v->key.size());
	if(!pkey)
	{
		error = "CHIAKI_TICKET_PUBKEY is not usable as an Ed25519 public key";
		return nullptr;
	}
	EVP_PKEY_free(pkey);
	if(audience.empty() || audience.size() > 64)
	{
		error = "ticket audience must be 1..64 characters";
		return nullptr;
	}
	v->audience_ = audience;
	v->started_at = (int64_t)time(nullptr);
	return v;
}

std::optional<TicketClaims> TicketVerifier::verify_and_consume(const std::string &ticket, std::string &reason)
{
	if(ticket.empty() || ticket.size() > kMaxTicketBytes)
	{
		reason = ticket.empty() ? "missing" : "too long";
		return std::nullopt;
	}
	const size_t dot1 = ticket.find('.');
	const size_t dot2 = dot1 == std::string::npos ? std::string::npos : ticket.find('.', dot1 + 1);
	if(dot2 == std::string::npos || ticket.find('.', dot2 + 1) != std::string::npos || ticket.compare(0, dot1, "v1") != 0)
	{
		reason = "bad format";
		return std::nullopt;
	}
	const std::string payload_b64 = ticket.substr(dot1 + 1, dot2 - dot1 - 1);
	std::vector<uint8_t> sig, payload;
	if(payload_b64.empty() || !b64url_decode(payload_b64, payload) || !b64url_decode(ticket.substr(dot2 + 1), sig)
			|| sig.size() != 64)
	{
		reason = "bad encoding";
		return std::nullopt;
	}
	if(!ed25519_verify(key, std::string(kSigningPrefix) + payload_b64, sig))
	{
		reason = "bad signature";
		return std::nullopt;
	}

	const json j = json::parse(payload.begin(), payload.end(), nullptr, false);
	TicketClaims c;
	std::string aud;
	if(!j.is_object() || !read_string(j, "aud", aud) || !read_string(j, "sub", c.sub)
			|| !read_string(j, "nonce", c.nonce) || !read_time(j, "iat", c.iat) || !read_time(j, "exp", c.exp))
	{
		reason = "bad claims";
		return std::nullopt;
	}
	if(aud != audience_)
	{
		reason = "wrong audience";
		return std::nullopt;
	}
	if(!all_of_class(c.sub, 1, 32, is_digit) || !all_of_class(c.nonce, 22, 64, is_b64url_char))
	{
		reason = "bad sub or nonce";
		return std::nullopt;
	}
	const int64_t now = (int64_t)time(nullptr);
	if(c.exp <= c.iat || c.exp - c.iat > kMaxLifetimeSec)
	{
		reason = "lifetime over 60 s";
		return std::nullopt;
	}
	if(c.iat > now + kClockSkewSec)
	{
		reason = "issued in the future (check clocks)";
		return std::nullopt;
	}
	if(now > c.exp + kClockSkewSec)
	{
		reason = "expired";
		return std::nullopt;
	}
	if(c.iat <= started_at + kClockSkewSec + 1)
	{
		reason = "issued too close to (or before) the bridge start";
		return std::nullopt;
	}

	std::lock_guard<std::mutex> lock(mutex);
	const auto mono_now = std::chrono::steady_clock::now();
	for(auto it = seen.begin(); it != seen.end();)
		it = mono_now - it->second > kNonceRetention ? seen.erase(it) : std::next(it);
	if(seen.count(c.nonce))
	{
		reason = "replayed";
		return std::nullopt;
	}
	if(seen.size() >= kMaxSeenNonces)
	{
		reason = "replay cache full";
		return std::nullopt;
	}
	seen.emplace(c.nonce, mono_now);
	return c;
}
