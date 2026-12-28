// SPDX-License-Identifier: LicenseRef-AGPL-3.0-only-OpenSSL

#pragma once

#include <algorithm>
#include <chrono>
#include <cstddef>

inline constexpr size_t kMaxInputMessageBytes = 1024;

// How much input one page may send (token bucket). For one thread at a time.
class InputBudget
{
public:
	bool take()
	{
		const auto now = Clock::now();
		const double elapsed = std::chrono::duration<double>(now - last).count();
		last = now;
		tokens = std::min(kBurst, tokens + elapsed * kRatePerSec);
		if(tokens < 1.0)
			return false;
		tokens -= 1.0;
		return true;
	}

private:
	using Clock = std::chrono::steady_clock;

	static constexpr double kRatePerSec = 400; // stock client: <= 250 "cs"/s, it looks every 4 ms
	static constexpr double kBurst = 250;      // a line that stood still brings them all at once, the newest last

	double tokens = kBurst;
	Clock::time_point last = Clock::now();
};
