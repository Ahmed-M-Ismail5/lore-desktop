// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { createAction } from "@reduxjs/toolkit";

// lastLoadedRepositoryHash outlives the route, so work keyed on it ends here.
export const repositoryRouteExited = createAction("repository/routeExited");
