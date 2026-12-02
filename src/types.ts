export interface AgentBudget {
  limit: number;
  spent: number;
  calls: number;
}

export interface BudgetState {
  limit: number | null;
  spent: number;
  calls: number;
  agents: Map<string, AgentBudget>;
  /**
   * The raw BLOCKRUN_BUDGET_LIMIT when it was set to something that is not a
   * positive USD amount. The operator asked for a cap and we cannot read it,
   * so every paid call is refused (checkBudget) until the process restarts
   * with a valid value. Unset means the env was unset, blank or valid. Not
   * writable from any tool: a cap the operator meant to set must not be
   * cleared by the agent it constrains.
   */
  invalidLimitEnv?: string;
}
