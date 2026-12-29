import { Prisma } from "../../prisma/generated/client/client";

export async function Mutation(where: Prisma.TodoWhereUniqueInput) {
    const { prisma, pubsub } = $$ctx(this);
    $$auth(this);

    const todo = await prisma.todo.delete({
        where: {
            id: where.id,
        },
    });

    pubsub.todos.publish("todos", { type: "deleted", todo });

    return todo;
}
