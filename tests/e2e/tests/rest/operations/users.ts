export function GET(search?: string, limit?: number) {
    return {
        search: search ?? null,
        limit: limit ?? 10,
        items: ["a", "b"],
    };
}

export function POST(data: { name: string; email: string }) {
    return {
        id: "1",
        name: data.name,
        email: data.email,
    };
}
