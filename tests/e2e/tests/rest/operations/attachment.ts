export async function POST(todoId: string, file: File, note?: string) {
    return {
        todoId,
        filename: file.name,
        size: file.size,
        type: file.type,
        text: await file.text(),
        note: note ?? null,
    };
}

export function GET(id: string): Blob {
    return new Blob([`binary:${id}`], {
        type: "application/octet-stream",
    });
}
