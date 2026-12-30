const escapeCsv = (value: string): string => {
    if (/[",\r\n]/.test(value)) {
        return `"${value.replace(/"/g, '""')}"`;
    }
    return value;
};

/**
 * Export all todos as a downloadable CSV file via REST.
 */
export async function GET(): Promise<Response> {
    const { prisma } = $$ctx(this);
    $$auth(this);

    const todos = await prisma.todo.findMany({
        orderBy: { createdAt: "desc" },
    });

    const header = "text,completed,createdAt,by";
    const rows = todos.map((todo) =>
        [
            escapeCsv(todo.text),
            String(todo.completed),
            todo.createdAt.toISOString(),
            escapeCsv(todo.ownerId),
        ].join(","),
    );
    const csv = `${[header, ...rows].join("\n")}\n`;

    return new Response(csv, {
        status: 200,
        headers: {
            "Content-Type": "text/csv; charset=utf-8",
            "Content-Disposition": 'attachment; filename="todos.csv"',
        },
    });
}
