import { Prisma } from "../../prisma/generated/client/client";

export async function Mutation(data: Omit<Prisma.TodoCreateInput, "ownerId">) {
    const { prisma, pubsub } = $$ctx(this);
    const { token } = $$auth(this);
    const email = token?.subject?.properties?.email;

    const todo = await prisma.todo.create({
        data: {
            ...data,
            ownerId: email,
        },
    });

    pubsub.todos.publish("todos", { type: "created", todo });

    return todo;
}
