import assert from "assert";

export interface RegisterPage {
  id?: number;
  simpleUrl: string;
  url: string;
}

export function RegisterPageConstructor(record: any): RegisterPage {
  const { id, simple_url: simpleUrl, url } = record;
  assert(typeof id === "number");
  assert(typeof simpleUrl === "string");
  assert(typeof url === "string");
  return { id, simpleUrl, url };
}
