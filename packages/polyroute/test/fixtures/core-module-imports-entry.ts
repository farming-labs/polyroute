export { default as echo } from "./echo/route.rs";
export { default as counter } from "./counter/route.rs";

// A route in a lazily loaded chunk, in a different directory from the entry.
export const lazyCrate = {
  fetch: async (request: Request) => (await import("./crate/route.rs")).default.fetch(request),
};
