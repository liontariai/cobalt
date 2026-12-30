import { Prisma } from "../../prisma/generated/client/client";

export async function Mutation(
    where: Omit<Prisma.TodoWhereUniqueInput, "AND" | "OR" | "NOT" | "ownerId">,
    data: Omit<Prisma.TodoUpdateInput, "ownerId">,
) {
    const { prisma, pubsub } = $$ctx(this);
    $$auth(this);

    const todo = await prisma.todo.update({
        where,
        data,
    });

    pubsub.todos.publish("todos", { type: "updated", todo });

    return todo;
}

export const __typename = "Todo";
