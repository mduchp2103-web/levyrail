import { Resolver } from "node:dns/promises";

/**
 * The addresses of a name, asked of the name servers directly, and cancellable. The system's own
 * lookup runs on Node's few shared threads and cannot be stopped: some names whose server never
 * answers would hold up every other lookup of the process. `cancel` ends what is still asked.
 * It does not read the hosts file. `servers`: tests only; default the system's name servers.
 */
export function resolverLookup(servers?: readonly string[]) {
  const resolver = new Resolver({ timeout: 2_000, tries: 2 });
  if (servers !== undefined) resolver.setServers(servers);
  return {
    lookup: async (host: string): Promise<{ address: string; family: number }[]> => {
      const [four, six] = await Promise.allSettled([
        resolver.resolve4(host),
        resolver.resolve6(host),
      ]);
      const found = [
        ...(four.status === "fulfilled" ? four.value : []).map((address) => ({
          address,
          family: 4,
        })),
        ...(six.status === "fulfilled" ? six.value : []).map((address) => ({ address, family: 6 })),
      ];
      if (found.length === 0) throw new Error("no_address");
      return found;
    },
    cancel: () => {
      resolver.cancel();
    },
  };
}
