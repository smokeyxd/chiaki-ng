// SPDX-License-Identifier: LicenseRef-AGPL-3.0-only-OpenSSL

#pragma once

#include <cstdlib>
#include <string>

enum class EnvFlag
{
	Off,
	On,
	Invalid
};

inline EnvFlag env_flag_value(const char *name)
{
	const char *v = std::getenv(name);
	if(!v || !*v)
		return EnvFlag::Off;
	std::string s(v);
	for(auto &c : s)
		if(c >= 'A' && c <= 'Z')
			c = (char)(c - 'A' + 'a');
	if(s == "1" || s == "true" || s == "yes" || s == "on")
		return EnvFlag::On;
	if(s == "0" || s == "false" || s == "no" || s == "off")
		return EnvFlag::Off;
	return EnvFlag::Invalid;
}

inline bool env_flag_on(const char *name)
{
	return env_flag_value(name) == EnvFlag::On;
}

inline bool env_int_in_range(const char *name, long lo, long hi, long def, long &out)
{
	const char *v = std::getenv(name);
	if(!v || !*v)
	{
		out = def;
		return true;
	}
	char *end = nullptr;
	const long x = std::strtol(v, &end, 10);
	if(end == v || *end || x < lo || x > hi)
		return false;
	out = x;
	return true;
}
