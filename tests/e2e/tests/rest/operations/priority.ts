export enum Priority {
    Low = 1,
    High = 2,
}

export function GET_HELPER() {
    return "not-an-operation";
}

export function POST_PROCESS() {
    return "not-an-operation";
}

export function GET(priority: Priority) {
    return {
        priority,
        isNumber: typeof priority === "number",
    };
}
