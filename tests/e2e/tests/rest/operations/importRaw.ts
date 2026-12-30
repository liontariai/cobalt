export function POST(payload: Uint8Array) {
    return {
        byteLength: payload.byteLength,
        firstByte: payload[0] ?? null,
    };
}

export function PUT(payload: ArrayBuffer) {
    return {
        byteLength: payload.byteLength,
    };
}
