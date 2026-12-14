// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

export const NODE_DISTANCE = 40;
export const S_SHAPE_Y_OFFSET = NODE_DISTANCE / 2;
export const TARGET_NODE_SPACING_PX = 40;
export const BASE_SCALE = TARGET_NODE_SPACING_PX / NODE_DISTANCE;
export const Y_AXIS_SCALING_COEFF = 1.2;
export const NODE_RADIUS = 12;
export const LABEL_MARGIN = 4;
export const PILL_WIDTH = 44;
export const LABEL_SLOTS = 3;
export const MIN_LANE_REUSE_GAP = NODE_DISTANCE * LABEL_SLOTS;
export const CURVE_RADIUS_PX = 10;
export const SCALED_CURVE_RADIUS = CURVE_RADIUS_PX / BASE_SCALE;
export const ARCHIVE_ICON_HALF_SIZE = 9;
export const ARCHIVE_ICON_CONNECTOR_GAP = 6;
export const ARCHIVE_ICON_Y_OFFSET =
  NODE_RADIUS + ARCHIVE_ICON_CONNECTOR_GAP + ARCHIVE_ICON_HALF_SIZE;
