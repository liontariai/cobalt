import sdk, { _, type TodoChange } from "sdk";
import { useRef, useState } from "react";
import { TodoInput } from "@/routes/_index/TodoInput";
import { TodoItem } from "@/routes/_index/TodoItem";
import { useAsyncIterable } from "@/hooks/useAsyncGen";
import useSWR from "swr";
import { Link } from "react-router-dom";

export const getTodos = sdk.query.todos(_)().$lazy;
export const createTodo = sdk.mutation.createOneTodo(_)().$lazy;
export const updateTodo = sdk.mutation.updateOneTodo(_)().$lazy;
export const deleteTodo = sdk.mutation.deleteOneTodo(_)().$lazy;

export const streamTodos = sdk.subscription.streamTodos().$lazy;

export default function Index() {
    const [searchText, setSearchText] = useState("");
    const [todoText, setTodoText] = useState("");
    const [showError, setShowError] = useState(false);
    const searchTextRef = useRef(searchText);
    searchTextRef.current = searchText;

    const { data: todos, mutate: mutateTodos } = useSWR(
        ["todos", searchText],
        () =>
            getTodos({
                where: {
                    text: {
                        contains: searchText || undefined,
                    },
                },
            }),
    );

    const handleAddTodo = () => {
        if (todoText.trim() === "") {
            setShowError(true);
            setTimeout(() => setShowError(false), 3000);
            return;
        }
        createTodo({
            data: { text: todoText, completed: false },
        })
            .then(() => setTodoText(""))
            .then(() => mutateTodos());
    };

    useAsyncIterable(
        async () => await streamTodos(),
        (change: TodoChange) => {
            void mutateTodos(
                (current) => {
                    const list = current ?? [];
                    if (change.type === "deleted") {
                        return list.filter((item) => item.id !== change.id);
                    }
                    const visible =
                        !searchTextRef.current ||
                        change.text.includes(searchTextRef.current);
                    if (!visible) {
                        return list.filter((item) => item.id !== change.id);
                    }
                    if (list.some((item) => item.id === change.id)) {
                        return list.map((item) =>
                            item.id === change.id ? change : item,
                        );
                    }
                    return [...list, change];
                },
                { revalidate: false },
            );
        },
        () => {},
    );

    return (
        <div className="relative min-h-screen bg-gradient-to-r from-blue-400 to-purple-500 dark:from-blue-950 dark:to-purple-950 flex items-center justify-center p-4">
            <Link
                to="/logout"
                className="absolute top-4 right-4 text-black dark:text-gray-100 text-sm rounded-md p-2 bg-white/80 dark:bg-gray-800/80 hover:bg-red-600 hover:text-white transition-colors duration-300"
            >
                Logout
            </Link>
            <div className="bg-white dark:bg-gray-900 rounded-lg shadow-xl p-8 w-full max-w-2xl">
                <h1 className="text-4xl font-bold mb-8 text-center text-gray-800 dark:text-gray-100">
                    Beautiful Todo App
                </h1>
                <TodoInput
                    todoText={todoText}
                    setTodoText={setTodoText}
                    searchText={searchText}
                    setSearchText={setSearchText}
                    handleAddTodo={handleAddTodo}
                    showError={showError}
                    setShowError={setShowError}
                />
                <ul className="space-y-4">
                    {todos
                        ?.sort((a, b) => (a.createdAt > b.createdAt ? -1 : 1))
                        ?.sort((a, b) =>
                            a.completed ? 1 : b.completed ? -1 : 0,
                        )
                        .map((todo) => (
                            <TodoItem
                                key={todo.id}
                                todo={todo}
                                mutateTodos={mutateTodos}
                                animate={!searchText.length}
                            />
                        ))}
                </ul>
            </div>
        </div>
    );
}
