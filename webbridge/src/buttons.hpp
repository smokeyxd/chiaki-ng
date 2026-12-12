// SPDX-License-Identifier: LicenseRef-AGPL-3.0-only-OpenSSL

#pragma once

#include <chiaki/controller.h>

#include <cstdint>
#include <string>
#include <vector>

// The buttons the owner can block, by the names CHIAKI_BLOCKED_BUTTONS and
// /api/buttons use. PS is not in the list: it opens the console's own menu
// (store, settings, users), so only its own switch lets it through, for one
// session at a time (BridgeServer::Stream::ps_allowed).
struct ButtonName
{
	const char *name;
	uint32_t bit;
};

inline constexpr ButtonName kButtons[] = {
	{"cross", CHIAKI_CONTROLLER_BUTTON_CROSS},
	{"circle", CHIAKI_CONTROLLER_BUTTON_MOON},
	{"square", CHIAKI_CONTROLLER_BUTTON_BOX},
	{"triangle", CHIAKI_CONTROLLER_BUTTON_PYRAMID},
	{"up", CHIAKI_CONTROLLER_BUTTON_DPAD_UP},
	{"down", CHIAKI_CONTROLLER_BUTTON_DPAD_DOWN},
	{"left", CHIAKI_CONTROLLER_BUTTON_DPAD_LEFT},
	{"right", CHIAKI_CONTROLLER_BUTTON_DPAD_RIGHT},
	{"l1", CHIAKI_CONTROLLER_BUTTON_L1},
	{"r1", CHIAKI_CONTROLLER_BUTTON_R1},
	{"l2", CHIAKI_CONTROLLER_ANALOG_BUTTON_L2},
	{"r2", CHIAKI_CONTROLLER_ANALOG_BUTTON_R2},
	{"l3", CHIAKI_CONTROLLER_BUTTON_L3},
	{"r3", CHIAKI_CONTROLLER_BUTTON_R3},
	{"create", CHIAKI_CONTROLLER_BUTTON_SHARE},
	{"options", CHIAKI_CONTROLLER_BUTTON_OPTIONS},
	{"touchpad", CHIAKI_CONTROLLER_BUTTON_TOUCHPAD},
};

constexpr uint32_t kAllButtons = [] {
	uint32_t mask = 0;
	for(const auto &b : kButtons)
		mask |= b.bit;
	return mask;
}();

constexpr uint32_t kBlockedByDefault = CHIAKI_CONTROLLER_BUTTON_SHARE | CHIAKI_CONTROLLER_BUTTON_OPTIONS
	| CHIAKI_CONTROLLER_BUTTON_TOUCHPAD;

inline uint32_t button_bit(const std::string &name)
{
	for(const auto &b : kButtons)
		if(name == b.name)
			return b.bit;
	return 0;
}

inline std::vector<std::string> button_names(uint32_t mask)
{
	std::vector<std::string> out;
	for(const auto &b : kButtons)
		if(mask & b.bit)
			out.push_back(b.name);
	return out;
}

inline std::string button_list(uint32_t mask)
{
	std::string out;
	for(const auto &name : button_names(mask))
	{
		out += (out.empty() ? "" : ", ") + name;
		mask &= ~button_bit(name);
	}
	if(mask & CHIAKI_CONTROLLER_BUTTON_PS)
		out += out.empty() ? "PS" : ", PS";
	if(mask & ~(uint32_t)CHIAKI_CONTROLLER_BUTTON_PS)
		out += out.empty() ? "unknown" : ", unknown";
	return out.empty() ? "none" : out;
}
