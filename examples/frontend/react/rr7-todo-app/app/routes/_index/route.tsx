import sdk, { _, type TodoChange } from "sdk";
import { type ChangeEvent, useRef, useState } from "react";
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
    const [transferStatus, setTransferStatus] = useState<string | null>(null);
    const [isTransferring, setIsTransferring] = useState(false);
    const fileInputRef = useRef<HTMLInputElement>(null);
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

    const handleExportCsv = async () => {
        setIsTransferring(true);
        setTransferStatus(null);
        try {
            const csv = await sdk.getTodosExport;
            const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
            const url = URL.createObjectURL(blob);
            const anchor = document.createElement("a");
            anchor.href = url;
            anchor.download = "todos.csv";
            document.body.appendChild(anchor);
            anchor.click();
            anchor.remove();
            URL.revokeObjectURL(url);
            setTransferStatus("Exported todos.csv via REST");
        } catch (err) {
            setTransferStatus(
                `Export failed: ${err instanceof Error ? err.message : String(err)}`,
            );
        } finally {
            setIsTransferring(false);
        }
    };

    const handleImportCsv = async (event: ChangeEvent<HTMLInputElement>) => {
        const file = event.target.files?.[0];
        event.target.value = "";
        if (!file) return;

        setIsTransferring(true);
        setTransferStatus(null);
        try {
            const { imported } = await sdk.postTodosImport({
                $body: file,
            })(({ imported }) => ({ imported }));
            await mutateTodos();
            setTransferStatus(
                `Imported ${imported} ${imported === 1 ? "todo" : "todos"} via REST`,
            );
        } catch (err) {
            setTransferStatus(
                `Import failed: ${err instanceof Error ? err.message : String(err)}`,
            );
        } finally {
            setIsTransferring(false);
        }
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
                <div className="mb-6 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-800/60 px-4 py-2.5 text-sm">
                    <span className="text-gray-600 dark:text-gray-300">
                        CSV transfer{" "}
                        <span className="rounded bg-blue-100 dark:bg-blue-900/60 px-1.5 py-0.5 text-xs font-medium text-blue-700 dark:text-blue-300">
                            REST
                        </span>
                    </span>
                    <div className="flex items-center gap-2">
                        <input
                            ref={fileInputRef}
                            type="file"
                            accept=".csv,text/csv"
                            className="hidden"
                            onChange={handleImportCsv}
                        />
                        <button
                            type="button"
                            disabled={isTransferring}
                            onClick={() => fileInputRef.current?.click()}
                            className="rounded-md border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-800 px-3 py-1.5 font-medium text-gray-700 dark:text-gray-200 hover:bg-gray-100 dark:hover:bg-gray-700 disabled:opacity-50 transition-colors"
                        >
                            Import CSV
                        </button>
                        <button
                            type="button"
                            disabled={isTransferring}
                            onClick={handleExportCsv}
                            className="rounded-md bg-indigo-500 hover:bg-indigo-600 px-3 py-1.5 font-medium text-white disabled:opacity-50 transition-colors"
                        >
                            Export CSV
                        </button>
                    </div>
                    {transferStatus && (
                        <p className="w-full text-xs text-gray-600 dark:text-gray-300">
                            {transferStatus}
                        </p>
                    )}
                </div>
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
