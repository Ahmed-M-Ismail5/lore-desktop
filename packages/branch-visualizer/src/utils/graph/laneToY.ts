// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { NODE_DISTANCE, Y_AXIS_SCALING_COEFF } from "./layoutConstants";

export const laneToY = (lane: number): number =>
  lane * NODE_DISTANCE * Y_AXIS_SCALING_COEFF;
