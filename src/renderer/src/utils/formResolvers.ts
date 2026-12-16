// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { FIELD_LIMITS } from "@renderer/utils/fieldLimits";
import {
  addError,
  checkString,
  createResolver,
  requiredError,
  type FlatErrors,
} from "@renderer/utils/fieldValidation";

import type { Option } from "@epicgames/eds-react";

export type CreateRepositoryFormSchema = {
  repoName: string;
  locationOnDisk: string;
};

export const createRepositoryResolver =
  createResolver<CreateRepositoryFormSchema>((values) => {
    const errors: FlatErrors = Object.create(null);
    if (values.repoName === undefined) {
      requiredError(errors, "repoName");
    } else {
      checkString(errors, "repoName", values.repoName, {
        minLength: 1,
        maxLength: FIELD_LIMITS.REPOSITORY_NAME,
      });
    }
    if (values.locationOnDisk === undefined) {
      requiredError(errors, "locationOnDisk");
    } else {
      checkString(errors, "locationOnDisk", values.locationOnDisk, {});
    }
    return errors;
  });

export type NewBranchFormSchema = {
  branchBaseValue: Option<string>;
  branchNewValue: string;
};

export const newBranchResolver = createResolver<NewBranchFormSchema>(
  (values) => {
    const errors: FlatErrors = Object.create(null);
    const base = values.branchBaseValue;
    if (base !== undefined) {
      if (typeof base !== "object" || base === null || Array.isArray(base)) {
        addError(errors, "branchBaseValue", "type", "must be object");
      } else {
        const option = base as Record<string, unknown>;
        for (const key of ["label", "value"]) {
          if (option[key] === undefined) {
            requiredError(errors, `branchBaseValue.${key}`);
          } else {
            checkString(errors, `branchBaseValue.${key}`, option[key], {});
          }
        }
        if (option.disabled !== undefined && option.disabled !== null) {
          if (typeof option.disabled !== "boolean") {
            addError(
              errors,
              "branchBaseValue.disabled",
              "type",
              "must be boolean"
            );
          }
        }
      }
    }
    if (values.branchNewValue === undefined) {
      requiredError(errors, "branchNewValue");
    } else {
      checkString(errors, "branchNewValue", values.branchNewValue, {
        maxLength: FIELD_LIMITS.BRANCH_NAME,
      });
    }
    return errors;
  }
);

export type SubmitChangesFormSchema = {
  summary: string;
  description: string;
};

export const submitChangesResolver = createResolver<SubmitChangesFormSchema>(
  (values) => {
    const errors: FlatErrors = Object.create(null);
    if (values.summary === undefined) {
      requiredError(errors, "summary");
    } else if (typeof values.summary !== "string") {
      addError(errors, "summary", "type", "must be string");
    } else if (!/\S/.test(values.summary)) {
      addError(
        errors,
        "summary",
        "minLength",
        "submit.errors.summary.required"
      );
    } else {
      checkString(errors, "summary", values.summary, {
        maxLength: FIELD_LIMITS.COMMIT_SUMMARY,
      });
    }
    if (values.description === undefined) {
      requiredError(errors, "description");
    } else {
      checkString(errors, "description", values.description, {
        maxLength: FIELD_LIMITS.COMMIT_DESCRIPTION,
      });
    }
    return errors;
  }
);
