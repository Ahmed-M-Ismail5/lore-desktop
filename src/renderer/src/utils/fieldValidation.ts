// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { toNestErrors } from "@hookform/resolvers";

import type { FieldError, FieldValues, Resolver } from "react-hook-form";

// Messages match the ones ajv produced, so existing behavior is unchanged.
export type FlatErrors = Record<string, FieldError>;

export function addError(
  errors: FlatErrors,
  path: string,
  type: string,
  message: string
): void {
  if (!errors[path]) {
    errors[path] = { type, message };
  }
}

export function requiredError(errors: FlatErrors, path: string): void {
  const property = path.slice(path.lastIndexOf(".") + 1);
  addError(
    errors,
    path,
    "required",
    `must have required property '${property}'`
  );
}

// Returns true when the value is a string that may be checked further.
export function checkString(
  errors: FlatErrors,
  path: string,
  value: unknown,
  limits: { minLength?: number; maxLength?: number }
): value is string {
  if (typeof value !== "string") {
    addError(errors, path, "type", "must be string");
    return false;
  }
  const { minLength, maxLength } = limits;
  // Ajv counts code points, not UTF-16 units. A nonempty-only check needs
  // no count, so skip allocating a code-point array for large pastes.
  const nonemptyOnly =
    maxLength === undefined && (minLength === undefined || minLength <= 1);
  const length = nonemptyOnly ? value.length : [...value].length;
  if (minLength !== undefined && length < minLength) {
    addError(
      errors,
      path,
      "minLength",
      `must NOT have fewer than ${minLength} characters`
    );
  }
  if (maxLength !== undefined && length > maxLength) {
    addError(
      errors,
      path,
      "maxLength",
      `must NOT have more than ${maxLength} characters`
    );
  }
  return true;
}

export function createResolver<T extends FieldValues>(
  validate: (values: Record<string, unknown>) => FlatErrors
): Resolver<T> {
  return async (values, _context, options) => {
    const errors = validate(values as Record<string, unknown>);
    if (Object.keys(errors).length === 0) {
      return { values, errors: {} };
    }
    return { values: {}, errors: toNestErrors<T>(errors, options) };
  };
}
