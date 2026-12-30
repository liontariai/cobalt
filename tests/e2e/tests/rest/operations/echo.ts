export function POST(
    value: string | null,
    payload: string | { count: number },
) {
    return {
        value,
        valueIsNull: value === null,
        payload,
        payloadType: typeof payload,
    };
}
