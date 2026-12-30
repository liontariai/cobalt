export function GET(pair?: [name: string, age: number]) {
    return pair ?? (["Ada", 42] as [name: string, age: number]);
}
