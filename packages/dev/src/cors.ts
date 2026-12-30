export const corsifyHeaders = (headers?: Headers): Headers => {
    const result = new Headers(headers);
    result.set("Access-Control-Allow-Origin", "*");
    result.set(
        "Access-Control-Allow-Methods",
        "GET, POST, PUT, PATCH, DELETE, OPTIONS",
    );
    result.set("Access-Control-Allow-Headers", "Content-Type, Authorization");
    return result;
};

export const corsifyResponse = (resp: Response): Response => {
    return new Response(resp.body, {
        status: resp.status,
        statusText: resp.statusText,
        headers: corsifyHeaders(resp.headers),
    });
};
