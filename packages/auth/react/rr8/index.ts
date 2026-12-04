import { type LoaderFunctionArgs } from "react-router";
import {
    accessTokenFromCookie,
    createAuthLoader,
    getCookie,
    type AuthLoaderHooks,
    type AuthLoaderOptions,
} from "../auth-loader";

export { accessTokenFromCookie, getCookie };
export type { AuthLoaderOptions };

type LoaderArgs = LoaderFunctionArgs & { url?: URL };

export function makeAuthLoader(
    options: AuthLoaderOptions,
    onAuth?: AuthLoaderHooks["onAuth"],
    onError?: AuthLoaderHooks["onError"],
) {
    const run = createAuthLoader(options, { onAuth, onError });
    return async ({ request, url }: LoaderArgs) => {
        return run({
            request,
            url: url ?? new URL(request.url),
        });
    };
}
