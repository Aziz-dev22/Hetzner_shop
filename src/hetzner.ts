export type HetznerServer = {
  id: number; name: string; status: string;
  public_net?: { ipv4?: { ip?: string }; ipv6?: { ip?: string } };
  server_type?: { name?: string };
  location?: { name?: string };
  /** @deprecated Hetzner removed datacenter from the Cloud API in 2026. */
  datacenter?: { location?: { name?: string } };
  created?: string;
};

const API = "https://api.hetzner.cloud/v1";

export class HetznerClient {
  constructor(private token: string) {
    if (!token) throw new Error("Hetzner API token is missing");
  }

  private async request<T>(path: string, init: RequestInit = {}): Promise<T> {
    const response = await fetch(API + path, {
      ...init,
      headers: {
        Authorization: `Bearer ${this.token}`,
        "Content-Type": "application/json",
        ...(init.headers || {}),
      },
    });
    const data = await response.json().catch(() => ({})) as T & { error?: { code?: string; message?: string } };
    if (!response.ok) {
      const code = data.error?.code || "api_error";
      const message = data.error?.message || response.statusText;
      throw new Error(`Hetzner ${response.status} [${code}]: ${message}`);
    }
    return data;
  }

  async listServers(): Promise<HetznerServer[]> {
    const all: HetznerServer[] = [];
    let page = 1;
    while (true) {
      const result = await this.request<{ servers: HetznerServer[]; meta?: { pagination?: { next_page?: number | null } } }>(`/servers?per_page=50&page=${page}`);
      all.push(...(result.servers || []));
      const next = result.meta?.pagination?.next_page;
      if (!next) break;
      page = next;
    }
    return all;
  }

  async getServer(id: number): Promise<HetznerServer & { ingoing_traffic?: number; outgoing_traffic?: number }> {
    const result = await this.request<{ server: HetznerServer & { ingoing_traffic?: number; outgoing_traffic?: number } }>(`/servers/${id}`);
    return result.server;
  }

  async serverAction(id: number, action: "poweron"|"poweroff"|"reboot"|"reset"): Promise<void> {
    await this.request(`/servers/${id}/actions/${action}`, { method: "POST", body: "{}" });
  }

  async deleteServer(id: number): Promise<void> {
    await this.request(`/servers/${id}`, { method: "DELETE" });
  }

  async changePassword(id: number): Promise<string> {
    const result = await this.request<{ root_password: string }>(`/servers/${id}/actions/reset_password`, { method: "POST", body: "{}" });
    return result.root_password;
  }

  async rebuild(id: number, image: string): Promise<void> {
    await this.request(`/servers/${id}/actions/rebuild`, { method: "POST", body: JSON.stringify({ image }) });
  }

  async createServer(input: { name: string; server_type: string; image: string; location: string; include_ipv6?: boolean; order_id?: number }): Promise<HetznerServer> {
    const { include_ipv6, order_id, ...serverInput } = input;
    const labels = order_id ? { baluch_order_id: String(order_id) } : undefined;
    const result = await this.request<{ server: HetznerServer }>("/servers", { method: "POST", body: JSON.stringify({ ...serverInput, labels, public_net: { enable_ipv4: true, enable_ipv6: include_ipv6 === true }, start_after_create: true }) });
    return result.server;
  }

  async getServerType(name: string): Promise<any> {
    const types = await this.listServerTypes() as Array<{ name?: string }>;
    return types.find((item) => item.name === name) || null;
  }

  async listServerTypes(): Promise<unknown[]> {
    const result = await this.request<{ server_types: unknown[] }>("/server_types?per_page=50");
    return result.server_types || [];
  }

  async listLocations(): Promise<unknown[]> {
    const result = await this.request<{ locations: unknown[] }>("/locations?per_page=50");
    return result.locations || [];
  }

  async createPrimaryIP(input: { name: string; type: "ipv4" | "ipv6"; location?: string; assigneeId?: number }): Promise<{ id: number; ip: string; type: string }> {
    const payload: Record<string, unknown> = { name: input.name, type: input.type };
    if (input.location) payload.location = input.location;
    if (input.assigneeId !== undefined) {
      payload.assignee_type = "server";
      payload.assignee_id = input.assigneeId;
    } else if (!input.location) {
      throw new Error("location_required_for_unassigned_primary_ip");
    }
    const result = await this.request<{ primary_ip: { id: number; ip: string; type: string } }>("/primary_ips", { method: "POST", body: JSON.stringify(payload) });
    return result.primary_ip;
  }

  async assignPrimaryIP(ipId: number, serverId: number): Promise<void> {
    const result = await this.request<{ action?: { id?: number } }>(`/primary_ips/${ipId}/actions/assign`, { method: "POST", body: JSON.stringify({ assignee_type: "server", assignee_id: serverId }) });
    await this.waitAction(result.action?.id);
  }

  async unassignPrimaryIP(ipId: number): Promise<void> {
    const result = await this.request<{ action?: { id?: number } }>(`/primary_ips/${ipId}/actions/unassign`, { method: "POST", body: "{}" });
    await this.waitAction(result.action?.id);
  }

  private async waitAction(actionId?: number): Promise<void> {
    if (!actionId) return;
    const deadline = Date.now() + 120000;
    while (Date.now() < deadline) {
      const result = await this.request<{ action: { status: string; error?: { code?: string; message?: string } } }>(`/actions/${actionId}`);
      if (result.action.status === "success") return;
      if (result.action.status === "error") throw new Error(`Hetzner action failed: ${result.action.error?.code || "unknown"} ${result.action.error?.message || ""}`);
      await new Promise(resolve => setTimeout(resolve, 3000));
    }
    throw new Error("Hetzner action timeout");
  }

  async deletePrimaryIP(id: number): Promise<void> {
    await this.request(`/primary_ips/${id}`, { method: "DELETE" });
  }

  async listPrimaryIPs(): Promise<unknown[]> {
    const all: unknown[] = [];
    let page = 1;
    while (true) {
      const result = await this.request<{ primary_ips: unknown[]; meta?: { pagination?: { next_page?: number | null } } }>(`/primary_ips?per_page=50&page=${page}`);
      all.push(...(result.primary_ips || []));
      const next = result.meta?.pagination?.next_page;
      if (!next) break;
      page = next;
    }
    return all;
  }
}