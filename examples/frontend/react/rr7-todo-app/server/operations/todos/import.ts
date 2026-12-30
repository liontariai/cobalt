const parseCsvLine = (line: string): string[] => {
    const fields: string[] = [];
    let current = "";
    let inQuotes = false;

    for (let i = 0; i < line.length; i++) {
        const ch = line[i]!;
        if (inQuotes) {
            if (ch === '"' && line[i + 1] === '"') {
                current += '"';
                i++;
            } else if (ch === '"') {
                inQuotes = false;
            } else {
                current += ch;
            }
        } else if (ch === '"') {
            inQuotes = true;
        } else if (ch === ",") {
            fields.push(current);
            current = "";
        } else {
            current += ch;
        }
    }
    fields.push(current);
    return fields;
};

/**
 * Import todos from an uploaded CSV file (single raw file body via `$body`).
 */
export async function POST($body: File) {
    const { prisma, pubsub } = $$ctx(this);
    const { token } = $$auth(this);
    const email = token?.subject?.properties?.email;

    const raw = await $body.text();
    const lines = raw
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);

    let startIndex = 0;
    if (lines.length > 0 && lines[0]!.toLowerCase().startsWith("text,")) {
        startIndex = 1;
    }

    let imported = 0;
    for (let i = startIndex; i < lines.length; i++) {
        const [rawText, rawCompleted] = parseCsvLine(lines[i]!);
        const text = (rawText ?? "").trim();
        if (!text) continue;

        const completed = (rawCompleted ?? "").trim().toLowerCase() === "true";
        const todo = await prisma.todo.create({
            data: {
                text,
                completed,
                ownerId: email,
            },
        });
        pubsub.todos.publish("todos", { type: "created", todo });
        imported++;
    }

    return { imported };
}
