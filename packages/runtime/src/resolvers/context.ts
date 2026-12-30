export type CTX = {
    __cobalt: CobaltGlobalObject["__cobalt"];
    headers: Headers;
};

export class AuthError extends Error {
    public readonly status = 401;

    constructor(message: string, options?: { cause?: unknown }) {
        super(message, options);
        this.name = "AuthError";
    }
}

// RFC 9110: the auth-scheme token is case-insensitive.
// RFC 6750 / OAuth 2.1: credentials = "Bearer" 1*SP b64token
// (one or more spaces, then a single credential with no whitespace).
const BEARER_CREDENTIAL = /^bearer[ ]+(\S+)$/i;
const BEARER_SCHEME = /^bearer(?=[ ]|$)/i;

const accessTokenFromAuthorization = (
    header: string | null,
): { token: string; malformed: boolean } => {
    const value = header?.trim() ?? "";
    if (!value) return { token: "", malformed: false };

    const bearer = BEARER_CREDENTIAL.exec(value);
    if (bearer) return { token: bearer[1], malformed: false };

    // "Bearer" with no credential, or with more than one token.
    if (BEARER_SCHEME.test(value)) {
        return { token: "", malformed: true };
    }

    return { token: value, malformed: false };
};

export const makeAuthedCTX = async (ctx: CTX) => {
    const __cobalt = ctx.__cobalt as CobaltGlobalObject["__cobalt"];

    const cobaltAuth = __cobalt?.auth;
    const oauth = cobaltAuth?.cobalt?.oauth;
    const { token, malformed } = accessTokenFromAuthorization(
        ctx.headers.get("Authorization"),
    );
    if (malformed && oauth) {
        throw new AuthError("Malformed Authorization header");
    }

    let authed;
    try {
        authed = await oauth?.verify(token);
    } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        throw new AuthError(message, { cause: err });
    }
    if (authed?.err) {
        const err = authed.err;
        const message = err instanceof Error ? err.message : String(err);
        throw new AuthError(message, { cause: err });
    }

    const $$auth = authed && {
        token: authed,
        query: cobaltAuth?.cobalt?.sdk.query,
        mutation: cobaltAuth?.cobalt?.sdk.mutation,
    };

    const that = {
        $$ctx: {
            ...ctx,
            $$auth,
        },
    };

    return that;
};
