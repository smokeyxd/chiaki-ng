// SPDX-License-Identifier: LicenseRef-AGPL-3.0-only-OpenSSL

#pragma once

#include <array>
#include <chrono>
#include <cstdint>
#include <memory>
#include <mutex>
#include <optional>
#include <string>
#include <unordered_map>

struct TicketClaims
{
	std::string sub;
	std::string nonce;
	int64_t iat = 0;
	int64_t exp = 0;
};

class TicketVerifier
{
public:
	static std::unique_ptr<TicketVerifier> create(const std::string &public_key, const std::string &audience,
			std::string &error);

	std::optional<TicketClaims> verify_and_consume(const std::string &ticket, std::string &reason);

	const std::string &audience() const { return audience_; }

private:
	TicketVerifier() = default;

	std::array<uint8_t, 32> key{};
	std::string audience_;
	int64_t started_at = 0;

	std::mutex mutex;
	std::unordered_map<std::string, std::chrono::steady_clock::time_point> seen;
};
