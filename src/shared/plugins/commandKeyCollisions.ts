// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

interface CommandDomainLike {
  readonly commands?: object;
}

export function collectCommandKeys(
  domains: readonly CommandDomainLike[]
): string[] {
  const keys: string[] = [];
  for (const domain of domains) {
    if (!domain.commands) continue;
    for (const k of Object.keys(domain.commands)) {
      if (!k.startsWith("$")) keys.push(k);
    }
  }
  return keys;
}

// The main bridge tries main commands first but the renderer bridge tries
// local renderer commands first, so a shared key would run different
// handlers depending on where the call originates.
export function assertNoCommandKeyCollisions(
  mainKeys: readonly string[],
  rendererDomains: readonly CommandDomainLike[]
): void {
  const mainKeySet: Record<string, true> = Object.create(null);
  for (const k of mainKeys) mainKeySet[k] = true;
  const collisions = [
    ...new Set(
      collectCommandKeys(rendererDomains).filter((k) => mainKeySet[k])
    ),
  ];
  if (collisions.length > 0) {
    throw new Error(
      `[plugins] command key registered in both main and renderer domains: ${collisions
        .map((k) => `"${k}"`)
        .join(
          ", "
        )}. Dispatch would depend on which process the call comes from.`
    );
  }
}
