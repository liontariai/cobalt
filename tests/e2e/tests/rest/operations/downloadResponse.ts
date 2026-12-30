export function GET(filename?: string): Response {
    const safeName = filename ?? "todos.csv";
    return new Response("id,title\n1,Ship REST\n", {
        status: 200,
        headers: {
            "Content-Type": "text/csv; charset=utf-8",
            "Content-Disposition": `attachment; filename="${safeName}"`,
        },
    });
}

export function POST(mime?: string): Response {
    return new Response("raw-bytes", {
        headers: {
            "Content-Type": mime ?? "application/pdf",
        },
    });
}
