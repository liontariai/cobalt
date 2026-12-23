export function GET(filter: { name?: string; address?: { city?: string } }) {
    return {
        name: filter.name ?? null,
        city: filter.address?.city ?? null,
    };
}
