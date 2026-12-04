import path from "path";

/**
 * TypeScript resolves `paths` from the tsconfig file. Targets must start with
 * `./` or `../`. `baseUrl` is the legacy directory those targets were relative to.
 */
export function toTsconfigRelativePath(mapping: string, baseUrl = "."): string {
    const normalized = mapping.replace(/\\/g, "/");
    if (normalized.startsWith("/") || /^[A-Za-z]:\//.test(normalized)) {
        return normalized;
    }

    const base = baseUrl.replace(/\\/g, "/").replace(/\/$/, "");
    const baseIsRoot = base === "" || base === "." || base === "./";

    if (
        (normalized.startsWith("./") || normalized.startsWith("../")) &&
        baseIsRoot
    ) {
        return normalized;
    }

    const basePart = baseIsRoot ? "" : base.replace(/^\.\//, "");
    const mapPart = normalized.replace(/^\.\//, "");
    const joined = path.posix.normalize(
        [basePart, mapPart].filter(Boolean).join("/"),
    );
    if (joined === "." || joined.startsWith("./") || joined.startsWith("../")) {
        return joined === "." ? "." : joined;
    }
    return `./${joined}`;
}

export function normalizeTsconfigPaths(
    paths: Record<string, string[]>,
    baseUrl = ".",
): Record<string, string[]> {
    return Object.fromEntries(
        Object.entries(paths).map(([key, values]) => [
            key,
            values.map((value) => toTsconfigRelativePath(value, baseUrl)),
        ]),
    );
}

/** Drop `baseUrl` and rewrite `paths` so they stay valid without it. Mutates `compilerOptions`. */
export function stripBaseUrlFromCompilerOptions<
    T extends {
        baseUrl?: string;
        paths?: Record<string, string[]>;
    },
>(compilerOptions: T): T {
    const baseUrl = compilerOptions.baseUrl ?? ".";
    if (compilerOptions.paths) {
        compilerOptions.paths = normalizeTsconfigPaths(
            compilerOptions.paths,
            baseUrl,
        );
    }
    delete compilerOptions.baseUrl;
    return compilerOptions;
}
