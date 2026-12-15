// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { memo } from "react";

import { BranchLabel } from "./BranchLabel";
import { GraphNodeType } from "../../types/types";
import { posTransform } from "../../utils/graph/appearance/elementProps";
import {
  BASE_SCALE,
  CANVAS_BACKGROUND_COLOR,
  GRAPH_WHITE,
  LABEL_MAX_WIDTH_PX,
  NODE_RADIUS,
  PILL_FILL,
  PILL_WIDTH,
  REWIND_ICON_FILL,
  REWIND_ICON_STROKE,
  SYNCED_DOT_COLOR,
  SYNCED_DOT_RADIUS_NODE,
  SYNCED_DOT_STROKE_WIDTH,
} from "../../utils/graph/constants";
import {
  type HexColor,
  getContrastingColor,
} from "../../utils/graph/getColorFromString";

import type { IBranchListEntry } from "../../state/selectors/selectBranches";
import type {
  IBranchLabelNode,
  IRevisionNode,
  TGraphNode,
} from "../../types/types";
import type { ILabelAppearance } from "../../utils/graph/appearance/labelAppearance";
import type { ReactNode } from "react";

export interface IGraphNodeProps {
  node: TGraphNode;
  branch?: IBranchListEntry;
  color: HexColor;
  radius?: number;
  text?: string;
  innerColor?: HexColor;
  isPushed?: boolean;
  showDot?: boolean;
  showRewindIcon?: boolean;
  laneY?: number;
  labelAppearance?: ILabelAppearance;
  selected?: boolean;
  shape?: "circle" | "pill";
}

interface IRevisionNodeProps extends IGraphNodeProps {
  node: IRevisionNode;
}

interface IEmptyBranchNodeProps extends IGraphNodeProps {
  node: IBranchLabelNode;
}

const ICON_COLOR = GRAPH_WHITE;
const NODE_STROKE_WIDTH = 3;

const EVENT_ICON_VIEWBOX_SIZE = 24;
const EVENT_ICON_GLYPH_HEIGHT_IN_VIEWBOX = 16;
const EVENT_ICON_GLYPH_HEIGHT = 12;
const EVENT_ICON_SIZE =
  (EVENT_ICON_VIEWBOX_SIZE * EVENT_ICON_GLYPH_HEIGHT) /
  EVENT_ICON_GLYPH_HEIGHT_IN_VIEWBOX;

const PILL_HEIGHT = 24;
const PILL_STROKE_WIDTH = 2;
const PILL_ICON_CENTER_OFFSET = 10;

interface IIconBox {
  x: number;
  y: number;
  size: number;
}

const iconBoxAt = (cx: number, size: number): IIconBox => ({
  x: cx - size / 2,
  y: -size / 2,
  size,
});

const PILL_RECT = {
  x: -PILL_WIDTH / 2,
  y: -PILL_HEIGHT / 2,
  width: PILL_WIDTH,
  height: PILL_HEIGHT,
  rx: PILL_HEIGHT / 2,
};
const PILL_LEFT_ICON = iconBoxAt(-PILL_ICON_CENTER_OFFSET, EVENT_ICON_SIZE);
const PILL_RIGHT_ICON = iconBoxAt(PILL_ICON_CENTER_OFFSET, EVENT_ICON_SIZE);
const PILL_DIVIDER = {
  x1: 0,
  x2: 0,
  y1: -EVENT_ICON_GLYPH_HEIGHT / 2,
  y2: EVENT_ICON_GLYPH_HEIGHT / 2,
};
const PILL_SYNCED_DOT_OFFSET = PILL_STROKE_WIDTH / 2 - SYNCED_DOT_RADIUS_NODE;

interface IEventIconProps {
  box: IIconBox;
  color: string;
}

const EventIconSvg = ({
  box,
  children,
}: {
  box: IIconBox;
  children: ReactNode;
}) => (
  <svg
    x={box.x}
    y={box.y}
    width={box.size}
    height={box.size}
    viewBox={`0 0 ${EVENT_ICON_VIEWBOX_SIZE} ${EVENT_ICON_VIEWBOX_SIZE}`}
    overflow="visible"
  >
    {children}
  </svg>
);

const BranchIcon = ({ box, color }: IEventIconProps) => (
  <EventIconSvg box={box}>
    <path
      d="M15 8H11V16H15V18H10L9.89746 17.9951C9.42703 17.9472 9.05278 17.573 9.00488 17.1025L9 17V7C9 6.44772 9.44772 6 10 6H15V8Z"
      fill={color}
    />
    <rect x="5" y="11" width="4" height="2" fill={color} />
    <path
      fillRule="evenodd"
      clipRule="evenodd"
      d="M15 10L19 7L15 4V10Z"
      fill={color}
    />
    <path
      fillRule="evenodd"
      clipRule="evenodd"
      d="M15 20L19 17L15 14V20Z"
      fill={color}
    />
  </EventIconSvg>
);

const MergeIcon = ({ box, color }: IEventIconProps) => (
  <EventIconSvg box={box}>
    <path d="M14 20H10V17H6L12 10.5L18 17H14V20Z" fill={color} />
    <path d="M10 8V4L14 4V8H19L15.5 12L12 8L8.5 12L5 8H10Z" fill={color} />
  </EventIconSvg>
);

const CloudIcon = ({
  cloudColor,
  bgColor,
}: {
  cloudColor: HexColor;
  bgColor: HexColor;
}) => (
  <g transform="translate(-5.5, -3.5)">
    <circle cx="5.5" cy="3.5" r="10" fill={bgColor} />
    <path
      fillRule="evenodd"
      clipRule="evenodd"
      d="M8.84439 2.82654C8.86014 2.82545 8.87588 2.82436 8.89194 2.82436C10.0562 2.82436 11 3.75928 11 4.91232C11 6.06536 10.0562 7 8.89194 7H2.49851V6.99664C1.10718 6.92944 0 5.79124 0 4.39684C0 3.03436 1.05742 1.91688 2.40351 1.80376C2.98029 0.7308 4.12083 0 5.43384 0C7.1325 0 8.5422 1.22304 8.81589 2.82828C8.82544 2.82786 8.83492 2.8272 8.84439 2.82654ZM5.5 1.41791L7.16605 3.08396C7.36132 3.27922 7.36132 3.59581 7.16605 3.79107C6.97079 3.98633 6.65421 3.98633 6.45895 3.79107L6 3.33212V5.87501C6 6.15116 5.77614 6.37501 5.5 6.37501C5.22386 6.37501 5 6.15116 5 5.87501V3.33212L4.54105 3.79107C4.34579 3.98633 4.02921 3.98633 3.83395 3.79107C3.63868 3.59581 3.63868 3.27922 3.83395 3.08396L5.5 1.41791Z"
      fill={cloudColor}
    />
  </g>
);

const REWIND_ICON_VIEWBOX_CENTER = 8;
const REWIND_ICON_OUTER_RADIUS_IN_VIEWBOX = 6;
const REWIND_ICON_DIAMETER_FRACTION_OF_NODE = 0.5;

const RewindIcon = ({ radius }: { radius: number }) => (
  <g
    transform={`scale(${(radius * REWIND_ICON_DIAMETER_FRACTION_OF_NODE) / REWIND_ICON_OUTER_RADIUS_IN_VIEWBOX}) translate(-${REWIND_ICON_VIEWBOX_CENTER}, -${REWIND_ICON_VIEWBOX_CENTER})`}
  >
    <path
      d="M8 2.5C11.0039 2.5 13.5 4.99614 13.5 8C13.5 11.0039 11.0039 13.5 8 13.5C4.99614 13.5 2.5 11.0039 2.5 8C2.5 4.99614 4.99614 2.5 8 2.5Z"
      fill={REWIND_ICON_FILL}
      stroke={REWIND_ICON_STROKE}
    />
    <path
      d="M7.99999 5.12598L7.99999 8.00039L9.72168 8.00039"
      stroke={REWIND_ICON_STROKE}
      strokeWidth="1.25"
      strokeLinecap="round"
    />
  </g>
);

export const RevisionNode = ({
  node,
  color,
  radius = NODE_RADIUS,
  text,
  innerColor,
  isPushed,
  showDot,
  showRewindIcon,
  laneY = 0,
  selected = false,
  shape = "circle",
}: IRevisionNodeProps) => {
  const nodeHasIcon =
    !showRewindIcon && (node.isBranchingPoint || node.isMergingPoint);
  const showBranchIconOnly =
    !showRewindIcon && node.isBranchingPoint && !node.isMergingPoint;
  const showMergeIconOnly =
    !showRewindIcon && node.isMergingPoint && !node.isBranchingPoint;
  const isPill = shape === "pill";
  const hasGlyphSlot = !showRewindIcon && !nodeHasIcon && !!text;
  const showCloudIcon = hasGlyphSlot && !!isPushed && !selected;
  const showText = hasGlyphSlot && !showCloudIcon;
  const fillColor = showRewindIcon
    ? REWIND_ICON_FILL
    : nodeHasIcon
      ? CANVAS_BACKGROUND_COLOR
      : innerColor || color;
  const strokeColor = selected ? GRAPH_WHITE : color;
  const circleDotOffset =
    radius + NODE_STROKE_WIDTH / 2 - SYNCED_DOT_RADIUS_NODE;
  const syncedDot = isPill
    ? {
        x: PILL_WIDTH / 2 + PILL_SYNCED_DOT_OFFSET,
        y: PILL_HEIGHT / 2 + PILL_SYNCED_DOT_OFFSET,
      }
    : { x: circleDotOffset, y: circleDotOffset };
  const singleIconBox = iconBoxAt(0, (EVENT_ICON_SIZE * radius) / NODE_RADIUS);
  return (
    <g
      className="node pos"
      data-selected-node={selected ? "" : undefined}
      style={{ transform: posTransform(node.x, node.y, laneY) }}
    >
      <g transform={`scale(${1 / BASE_SCALE})`}>
        {isPill ? (
          <rect
            className="node-shape"
            {...PILL_RECT}
            fill={selected ? color : PILL_FILL}
            stroke={strokeColor}
            strokeWidth={PILL_STROKE_WIDTH}
          />
        ) : (
          <circle
            className="node-shape"
            r={radius}
            fill={fillColor}
            stroke={strokeColor}
            strokeWidth={NODE_STROKE_WIDTH}
          />
        )}
        {showText && (
          <text
            textAnchor="middle"
            dominantBaseline="central"
            fill={GRAPH_WHITE}
            fontSize="12"
            fontWeight="400"
            fontFamily="Roboto, sans-serif"
          >
            {text}
          </text>
        )}
        {showCloudIcon && (
          <CloudIcon
            cloudColor={getContrastingColor(fillColor)}
            bgColor={fillColor}
          />
        )}
        {showBranchIconOnly && (
          <BranchIcon box={singleIconBox} color={ICON_COLOR} />
        )}
        {showMergeIconOnly && (
          <MergeIcon box={singleIconBox} color={ICON_COLOR} />
        )}
        {isPill && (
          <>
            <MergeIcon box={PILL_LEFT_ICON} color={ICON_COLOR} />
            <line className="pill-divider" {...PILL_DIVIDER} />
            <BranchIcon box={PILL_RIGHT_ICON} color={ICON_COLOR} />
          </>
        )}
        {showRewindIcon && <RewindIcon radius={radius} />}
        {showDot && (
          <circle
            cx={syncedDot.x}
            cy={syncedDot.y}
            r={SYNCED_DOT_RADIUS_NODE}
            fill={SYNCED_DOT_COLOR}
            stroke={CANVAS_BACKGROUND_COLOR}
            strokeWidth={SYNCED_DOT_STROKE_WIDTH}
          />
        )}
      </g>
    </g>
  );
};

export const EmptyBranchNode = ({
  node,
  labelAppearance,
  laneY = 0,
}: IEmptyBranchNodeProps) => {
  if (!labelAppearance) {
    return null;
  }
  return (
    <BranchLabel
      appearance={labelAppearance}
      x={node.x}
      y={node.y}
      laneY={laneY}
      maxWidth={LABEL_MAX_WIDTH_PX}
    />
  );
};

export const GraphNode = memo(function GraphNode(props: IGraphNodeProps) {
  return props.node.type === GraphNodeType.REVISION ? (
    <RevisionNode {...(props as IRevisionNodeProps)} />
  ) : (
    <EmptyBranchNode {...(props as IEmptyBranchNodeProps)} />
  );
});
