export async function* Subscription() {
    const { pubsub } = $$ctx(this);
    const { token } = $$auth(this);
    const email = token?.subject?.properties?.email;

    for await (const change of await pubsub.todos.asyncIterator("todos")) {
        const { todo } = change;
        // only stream todos from other users
        if (todo.ownerId !== email) {
            yield {
                type: change.type,
                id: todo.id,
                text: todo.text,
                completed: todo.completed,
                createdAt: todo.createdAt,
                by: todo.ownerId,
            };
        }
    }
}

export const __typename = "TodoChange";
