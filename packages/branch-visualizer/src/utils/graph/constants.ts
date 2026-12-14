// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { themeVars } from "@epicgames/eds-react";

export const GRAPH_WHITE = themeVars.color.transparent.light["100"];
export const NODE_DISTANCE = 40; // World units between consecutive nodes
export const S_SHAPE_Y_OFFSET = NODE_DISTANCE / 2;
export const TARGET_NODE_SPACING_PX = 40; // Desired pixel spacing at base zoom
export const BASE_SCALE = TARGET_NODE_SPACING_PX / NODE_DISTANCE;
export const CANVAS_BACKGROUND_COLOR = "#1A1A1A";
export const Y_AXIS_SCALING_COEFF = 1.2;
export const NODE_RADIUS = 12;
export const LABEL_MARGIN = 4;
export const PILL_WIDTH = 44;
export const LABEL_SLOTS = 3; // Slots reserved per cascade level for label readability
// Clear space a branch needs before it may reuse another branch's lane. A break
// of one node gap is indistinguishable from the spacing between two revisions on
// a single branch, so the row reads as one branch changing colour. Three slots is
// the cascade reservation's label footprint, so the break is at least as wide as
// a label — the same spacing vocabulary the rest of the layout uses.
export const MIN_LANE_REUSE_GAP = NODE_DISTANCE * LABEL_SLOTS;
export const LABEL_MAX_WIDTH_PX = 88; // Rendered cap only; deliberately not derived from LABEL_SLOTS
export const CURVE_RADIUS_PX = 10;
export const SCALED_CURVE_RADIUS = CURVE_RADIUS_PX / BASE_SCALE; // Curve radius in world units
export const DEFAULT_LABEL_INTERVAL = 1200; // World units between branch labels
// Branch-phase revision histories now arrive one branch at a time over
// seconds; coalesce their store writes into one flush per interval so the
// graph rebuilds once instead of once per branch.
export const ARRIVAL_FLUSH_INTERVAL_MS = 250;
export const INITIAL_LOAD_REVISION_COUNT = 50;
export const DATED_FETCH_CAP = 100;
export const LORE_MAX_WALK_LENGTH = 2147483647;
export const PROGRESSIVE_ROUND_REVISION_TARGET = 100;
export const PROGRESSIVE_STEP_MAX_FACTOR = 4;
export const PROGRESSIVE_STEP_MIN_MS = 60_000;
export const ARCHIVE_ICON_HALF_SIZE = 9;
export const ARCHIVE_ICON_CORNER_RADIUS = 4;
export const ARCHIVE_ICON_CONNECTOR_GAP = 6;
export const ARCHIVE_ICON_FILL = "#171717";
export const ARCHIVE_ICON_STROKE = "#575757";
export const ARCHIVE_ICON_GLYPH_SIZE = 12;
export const ARCHIVE_ICON_Y_OFFSET =
  NODE_RADIUS + ARCHIVE_ICON_CONNECTOR_GAP + ARCHIVE_ICON_HALF_SIZE;
export const SYNCED_DOT_COLOR = "#8BC24A";
export const REWIND_ICON_FILL = "#FFA640";
export const REWIND_ICON_STROKE = "#242424";
export const SYNCED_DOT_RADIUS_NODE = 5;
export const SYNCED_DOT_RADIUS_ICON = 4;
export const SYNCED_DOT_STROKE_WIDTH = 2;
export const ARCHIVE_BADGE_RADIUS = 6;
export const ARCHIVE_BADGE_FILL = "#575757";
export const ARCHIVE_BADGE_TEXT_COLOR = "#BBBBBB";
export const ARCHIVE_BADGE_FONT_SIZE = 9;
export const GRAPH_FONT_FAMILY = "Roboto, sans-serif";
export const DATE_AXIS_LABEL_FONT_SIZE = 12;
export const DATE_AXIS_LABEL_FONT = `${DATE_AXIS_LABEL_FONT_SIZE}px ${GRAPH_FONT_FAMILY}`;
export const DATE_AXIS_LABEL_INSET_PX = 8;
export const DATE_AXIS_LABEL_PADDING_PX = DATE_AXIS_LABEL_INSET_PX * 2;
export const DATE_AXIS_PANEL_HEIGHT_PX = 31;
export const DATE_AXIS_BORDER_PX = 1;
export const DATE_AXIS_BORDER_COLOR = "#151515";
export const DATE_AXIS_PANEL_TOP_PX = 0;
export const DATE_AXIS_PANEL_BOTTOM_PX =
  DATE_AXIS_PANEL_TOP_PX + DATE_AXIS_PANEL_HEIGHT_PX;
export const DATE_AXIS_HEIGHT_PX =
  DATE_AXIS_PANEL_BOTTOM_PX + DATE_AXIS_BORDER_PX;
export const DATE_AXIS_PANEL_FILL = "#242424";
export const DATE_AXIS_DIVIDER_COLOR = themeVars.color.transparent.dark["100"];
export const DATE_AXIS_LABEL_COLOR = "#C0C0C0";
export const DATE_AXIS_DIVIDER_WIDTH_PX = 1;
// Inset a full stroke: centred on 0 the marker snaps outside the viewport.
export const DATE_AXIS_STICKY_LINE_X_PX = DATE_AXIS_DIVIDER_WIDTH_PX * 1.5;
export const DATE_AXIS_STICKY_DASH_ARRAY = "6 4";
// Fraction of the bucket's own width, so affordability scales with the bucket.
export const DATE_AXIS_SNAP_TOLERANCE = 0.25;
export const PERSONAL_BRANCH_NODE_RADIUS = 8;
export const CURRENT_PERSONAL_BRANCH_NODE_RADIUS = 10;
export const ELLIPSIS = "…";
export const PILL_FILL = "#171717";
export const PILL_DIVIDER_COLOR = "#222222";
export const PILL_DIVIDER_HOVER_COLOR = themeVars.color.border.subtle;

// Bottom-right overlay stack. ZoomControls holds the floor slot; the
// branch-load pill stacks above it so it never hides the zoom and focus
// buttons while branches stream in.
export const BOTTOM_OVERLAY_INSET_PX = 16;
// A 16px `sm` IconButton row plus the container's 2px block padding.
export const ZOOM_CONTROLS_HEIGHT_PX = 20;
export const BOTTOM_OVERLAY_STACK_GAP_PX = 8;
export const BRANCH_LOAD_PROGRESS_BOTTOM_PX =
  BOTTOM_OVERLAY_INSET_PX +
  ZOOM_CONTROLS_HEIGHT_PX +
  BOTTOM_OVERLAY_STACK_GAP_PX;
