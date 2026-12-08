import React from "react";

interface Props {
  children: React.ReactNode;
  label?: string;
  resetKey?: string | number | null;
  compact?: boolean;
  onReset?: () => void;
}

interface State {
  error: Error | null;
}

export class ErrorBoundary extends React.Component<Props, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo): void {
    console.error("[ErrorBoundary]", error, info.componentStack);
  }

  componentDidUpdate(prevProps: Props): void {
    if (this.state.error && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ error: null });
    }
  }

  private handleReset = (): void => {
    this.setState({ error: null });
    this.props.onReset?.();
  };

  render(): React.ReactNode {
    const { error } = this.state;
    if (!error) return this.props.children;

    const { label, compact } = this.props;
    return (
      <div
        role="alert"
        className={compact ? "inspector" : undefined}
        style={{
          padding: compact ? 16 : 32,
          display: "flex",
          flexDirection: "column",
          alignItems: compact ? "stretch" : "flex-start",
          gap: 10,
          maxWidth: compact ? undefined : 560,
          margin: compact ? undefined : "24px auto",
          background: "var(--panel)",
          border: compact ? undefined : "1px solid var(--border)",
          borderRadius: compact ? undefined : 8,
        }}
      >
        <strong style={{ color: "var(--danger)", fontSize: 14 }}>
          Something went wrong{label ? ` in ${label}` : ""}.
        </strong>
        <p style={{ margin: 0, color: "var(--ink-muted)", fontSize: 12.5 }}>
          An unexpected render error occurred in this view. You can reset the view or reload the page.
        </p>
        {error.message && (
          <pre
            className="mono"
            style={{
              margin: 0,
              padding: "8px 10px",
              fontSize: 11.5,
              background: "var(--panel-alt)",
              border: "1px solid var(--border)",
              borderRadius: 6,
              color: "var(--ink)",
              whiteSpace: "pre-wrap",
              wordBreak: "break-word",
              width: "100%",
            }}
          >
            {error.message}
          </pre>
        )}
        <div style={{ display: "flex", gap: 8, marginTop: 4 }}>
          <button type="button" className="tab-btn active" onClick={this.handleReset}>
            Reset view
          </button>
          <button type="button" className="tab-btn" onClick={() => window.location.reload()}>
            Reload page
          </button>
        </div>
      </div>
    );
  }
}
