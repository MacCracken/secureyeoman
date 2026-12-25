//! Departmental risk reports rendered from the stored register and scores:
//! the TS `DepartmentRiskReportGenerator`, in the same formats.

use std::collections::{BTreeMap, BTreeSet};
use std::fmt::Write;

use serde_json::json;

use crate::db::risk::{
    AppetiteBreach, DepartmentRow, DepartmentScoreRow, ExecutiveSummary, HeatmapCell,
    RegisterEntryRow, RegisterStats, TrendPoint,
};
use crate::routes::audit::csv_safe;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Format {
    Json,
    Html,
    Markdown,
    Csv,
}

impl Format {
    /// `?format=`; anything unknown is JSON, as in TS. The scorecard panel
    /// says `md`, the executive summary's export menu `markdown`.
    pub fn parse(raw: Option<&str>) -> Self {
        match raw {
            Some("html") => Self::Html,
            Some("md" | "markdown") => Self::Markdown,
            Some("csv") => Self::Csv,
            _ => Self::Json,
        }
    }

    pub fn content_type(self) -> &'static str {
        match self {
            Self::Json => "application/json",
            Self::Html => "text/html; charset=utf-8",
            Self::Markdown => "text/markdown; charset=utf-8",
            Self::Csv => "text/csv; charset=utf-8",
        }
    }
}

/// A department with its current register numbers and latest score.
pub struct Scorecard {
    pub department: DepartmentRow,
    pub latest_score: Option<DepartmentScoreRow>,
    pub stats: RegisterStats,
    pub top_risks: Vec<RegisterEntryRow>,
}

impl Scorecard {
    fn breaches(&self) -> &[AppetiteBreach] {
        self.latest_score
            .as_ref()
            .map_or(&[], |s| &s.appetite_breaches)
    }

    /// The TS `DepartmentScorecard` shape.
    pub fn to_json(&self) -> serde_json::Value {
        json!({
            "department": self.department.to_json(),
            "latestScore": self.latest_score,
            "openRisks": self.stats.open,
            "overdueRisks": self.stats.overdue,
            "criticalRisks": self.stats.critical,
            "appetiteBreaches": self.breaches(),
            "topRisks": self.top_risks,
        })
    }
}

fn level(score: f64) -> &'static str {
    match score {
        s if s >= 75.0 => "Critical",
        s if s >= 50.0 => "High",
        s if s >= 25.0 => "Medium",
        _ => "Low",
    }
}

fn level_color(score: f64) -> &'static str {
    match level(score) {
        "Critical" => "#dc2626",
        "High" => "#ea580c",
        "Medium" => "#d97706",
        _ => "#16a34a",
    }
}

fn capitalize(s: &str) -> String {
    let mut chars = s.chars();
    chars
        .next()
        .map(|c| c.to_uppercase().chain(chars).collect())
        .unwrap_or_default()
}

fn html(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&#39;")
}

/// Quoted when it has to be, and never read as a formula: titles come from
/// feeds outside this server.
fn csv_cell(s: &str) -> String {
    let safe = csv_safe(s);
    if s.contains([',', '"', '\n', '\r']) {
        format!("\"{safe}\"")
    } else {
        safe
    }
}

/// Text for a Markdown table cell, which a pipe or line break would split.
fn md_cell(s: &str) -> String {
    s.replace('|', "\\|").replace(['\n', '\r'], " ")
}

fn pretty(value: &serde_json::Value) -> String {
    format!("{value:#}")
}

/// An HTML page with the reports' shared styling.
fn page(title: &str, body: &str) -> String {
    format!(
        "<!DOCTYPE html>\n<html lang=\"en\"><head><meta charset=\"UTF-8\"/><title>{title}</title>\n\
         <style>body{{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;margin:0;\
         padding:32px;background:#f9fafb;color:#111827}}h1{{font-size:24px}}h2{{font-size:18px;\
         margin:32px 0 12px}}.meta{{color:#6b7280;font-size:13px}}table{{width:100%;\
         border-collapse:collapse;background:#fff;margin-bottom:24px}}th,td{{padding:8px 12px;\
         text-align:left;border-top:1px solid #f3f4f6}}th{{background:#f3f4f6;color:#6b7280;\
         font-size:12px;text-transform:uppercase}}</style></head>\n<body>\n<h1>{title}</h1>\n\
         {body}</body></html>"
    )
}

/// An HTML table under its own heading, or nothing without rows. Cells are
/// HTML already.
fn html_table(heading: &str, columns: &[&str], rows: &[Vec<String>]) -> String {
    if rows.is_empty() {
        return String::new();
    }
    let mut out = format!("<h2>{heading}</h2>\n<table><thead><tr>");
    for column in columns {
        let _ = write!(out, "<th>{column}</th>");
    }
    out.push_str("</tr></thead><tbody>\n");
    for row in rows {
        out.push_str("<tr>");
        for cell in row {
            let _ = write!(out, "<td>{cell}</td>");
        }
        out.push_str("</tr>\n");
    }
    out.push_str("</tbody></table>\n");
    out
}

/// A Markdown table, or `empty` without rows. Cells are escaped already.
fn md_table(columns: &[&str], rows: &[Vec<String>], empty: &str) -> String {
    if rows.is_empty() {
        return format!("_{empty}_\n");
    }
    let mut out = format!("| {} |\n|", columns.join(" | "));
    out.push_str(&"---|".repeat(columns.len()));
    out.push('\n');
    for row in rows {
        let _ = writeln!(out, "| {} |", row.join(" | "));
    }
    out
}

fn colored(score: f64) -> String {
    format!(
        "<span style=\"color:{};font-weight:600\">{score:.1}</span>",
        level_color(score)
    )
}

/// A department's scorecard with its 90-day trend.
pub fn scorecard(card: &Scorecard, trend: &[TrendPoint], format: Format) -> String {
    let name = &card.department.name;
    let (open, overdue, critical) = (card.stats.open, card.stats.overdue, card.stats.critical);
    let domains = card.latest_score.as_ref().map(|s| &s.domain_scores);
    let domains = domains.into_iter().flatten();
    match format {
        Format::Json => {
            let mut data = card.to_json();
            data["trend"] = json!(trend);
            pretty(&data)
        }
        Format::Csv => {
            let overall = card.latest_score.as_ref().map(|s| s.overall_score);
            let mut lines = vec![
                "metric,value".to_string(),
                format!("department_name,{}", csv_cell(name)),
                format!(
                    "overall_score,{}",
                    overall.map(|s| s.to_string()).unwrap_or_default()
                ),
                format!("open_risks,{open}"),
                format!("overdue_risks,{overdue}"),
                format!("critical_risks,{critical}"),
                format!("appetite_breaches,{}", card.breaches().len()),
            ];
            lines.extend(domains.map(|(d, s)| format!("domain_{},{s}", csv_cell(d))));
            lines.join("\n")
        }
        Format::Markdown => {
            let overall = card.latest_score.as_ref().map_or("N/A".to_string(), |s| {
                format!("{:.0}/100 — {}", s.overall_score, level(s.overall_score))
            });
            let domains: Vec<_> = domains
                .map(|(d, &s)| {
                    vec![
                        md_cell(&capitalize(d)),
                        format!("{s:.1}"),
                        level(s).to_string(),
                    ]
                })
                .collect();
            let breaches: Vec<_> = card
                .breaches()
                .iter()
                .map(|b| {
                    vec![
                        md_cell(&capitalize(&b.domain)),
                        format!("{:.1}", b.score),
                        b.threshold.to_string(),
                    ]
                })
                .collect();
            let risks: Vec<_> = card
                .top_risks
                .iter()
                .map(|r| {
                    vec![
                        md_cell(&r.title),
                        capitalize(&r.severity),
                        risk_score(r).to_string(),
                    ]
                })
                .collect();
            let trend: Vec<_> = trend
                .iter()
                .map(|t| {
                    vec![
                        t.date.to_rfc3339(),
                        format!("{:.1}", t.overall_score),
                        t.open_risks.to_string(),
                    ]
                })
                .collect();
            format!(
                "# Department Scorecard: {name}\n\n**Overall Score:** {overall}\n\
                 **Open Risks:** {open} | **Overdue:** {overdue} | **Critical:** {critical}\n\n\
                 ## Domain Scores\n\n{}\n## Appetite Breaches\n\n{}\n## Top Risks\n\n{}\n\
                 ## Trend (90 days)\n\n{}",
                md_table(
                    &["Domain", "Score", "Level"],
                    &domains,
                    "No scores available."
                ),
                md_table(&["Domain", "Score", "Threshold"], &breaches, "No breaches."),
                md_table(&["Title", "Severity", "Risk Score"], &risks, "No risks."),
                md_table(&["Date", "Score", "Open"], &trend, "No trend data."),
            )
        }
        Format::Html => {
            let overall = card.latest_score.as_ref().map_or("N/A".to_string(), |s| {
                format!("{} {}", colored(s.overall_score), level(s.overall_score))
            });
            let domains: Vec<_> = domains
                .map(|(d, &s)| vec![html(&capitalize(d)), level(s).to_string(), colored(s)])
                .collect();
            let breaches: Vec<_> = card
                .breaches()
                .iter()
                .map(|b| {
                    vec![
                        html(&capitalize(&b.domain)),
                        format!("{:.1}", b.score),
                        b.threshold.to_string(),
                    ]
                })
                .collect();
            let risks: Vec<_> = card
                .top_risks
                .iter()
                .map(|r| {
                    vec![
                        html(&r.title),
                        html(&capitalize(&r.severity)),
                        risk_score(r).to_string(),
                    ]
                })
                .collect();
            let body = format!(
                "<p class=\"meta\">{}</p>\n<p>Overall Risk Score: {overall}</p>\n\
                 <p><strong>{open}</strong> Open &middot; <strong>{overdue}</strong> Overdue \
                 &middot; <strong>{critical}</strong> Critical</p>\n{}{}{}",
                html(card.department.description.as_deref().unwrap_or_default()),
                html_table("Domain Scores", &["Domain", "Level", "Score"], &domains),
                html_table(
                    "Appetite Breaches",
                    &["Domain", "Score", "Threshold"],
                    &breaches
                ),
                html_table("Top Risks", &["Title", "Severity", "Risk Score"], &risks),
            );
            page(&format!("Department Scorecard: {}", html(name)), &body)
        }
    }
}

fn risk_score(entry: &RegisterEntryRow) -> i32 {
    entry.risk_score.unwrap_or(entry.likelihood * entry.impact)
}

/// The executive summary with the heatmap, or `None` for CSV, which the
/// summary has no table shape for (as in TS).
pub fn executive(
    summary: &ExecutiveSummary,
    heatmap: &[HeatmapCell],
    trends: &BTreeMap<String, Vec<TrendPoint>>,
    format: Format,
) -> Option<String> {
    let kpis = [
        ("Departments", summary.total_departments.to_string()),
        ("Open Risks", summary.total_open_risks.to_string()),
        ("Overdue", summary.total_overdue_risks.to_string()),
        ("Critical", summary.total_critical_risks.to_string()),
        ("Appetite Breaches", summary.appetite_breaches.to_string()),
        ("Average Score", format!("{:.1}", summary.average_score)),
    ];
    let kpi_rows: Vec<_> = kpis
        .into_iter()
        .map(|(label, value)| vec![label.to_string(), value])
        .collect();
    let breached = |b: bool| if b { "YES" } else { "No" }.to_string();
    Some(match format {
        Format::Csv => return None,
        Format::Json => {
            let mut data = json!(summary);
            data["heatmap"] = json!(heatmap);
            data["trends"] = json!(trends);
            pretty(&data)
        }
        Format::Markdown => {
            let departments: Vec<_> = summary
                .departments
                .iter()
                .map(|d| {
                    vec![
                        md_cell(&d.name),
                        format!("{:.0}", d.score),
                        d.open_risks.to_string(),
                        breached(d.breached),
                    ]
                })
                .collect();
            let cells: Vec<_> = heatmap
                .iter()
                .map(|c| {
                    vec![
                        md_cell(&c.department_name),
                        md_cell(&c.domain),
                        format!("{:.1}", c.score),
                        breached(c.breached),
                    ]
                })
                .collect();
            format!(
                "# Executive Risk Summary\n\n{}\n## Department Breakdown\n\n{}\n## Heatmap\n\n{}",
                md_table(&["Metric", "Value"], &kpi_rows, ""),
                md_table(
                    &["Department", "Score", "Open Risks", "Breached"],
                    &departments,
                    "No departments."
                ),
                md_table(
                    &["Department", "Domain", "Score", "Breached"],
                    &cells,
                    "No heatmap data."
                ),
            )
        }
        Format::Html => {
            let departments: Vec<_> = summary
                .departments
                .iter()
                .map(|d| {
                    vec![
                        html(&d.name),
                        colored(d.score),
                        d.open_risks.to_string(),
                        breached(d.breached),
                    ]
                })
                .collect();
            let body = format!(
                "{}{}{}",
                html_table("Summary", &["Metric", "Value"], &kpi_rows),
                html_table(
                    "Departments",
                    &["Department", "Score", "Open Risks", "Breached"],
                    &departments
                ),
                heatmap_table(heatmap),
            );
            page("Executive Risk Summary", &body)
        }
    })
}

/// Departments by domain; a domain a department has no score for is a dash.
fn heatmap_table(cells: &[HeatmapCell]) -> String {
    let domains: BTreeSet<&str> = cells.iter().map(|c| c.domain.as_str()).collect();
    let mut rows: BTreeMap<(&str, &str), BTreeMap<&str, &HeatmapCell>> = BTreeMap::new();
    for cell in cells {
        rows.entry((&cell.department_name, &cell.department_id))
            .or_default()
            .insert(&cell.domain, cell);
    }
    let headings: Vec<String> = std::iter::once("Department".to_string())
        .chain(domains.iter().map(|d| html(&capitalize(d))))
        .collect();
    let headings: Vec<&str> = headings.iter().map(String::as_str).collect();
    let rows: Vec<_> = rows
        .into_iter()
        .map(|((name, _), scores)| {
            std::iter::once(html(name))
                .chain(domains.iter().map(|d| match scores.get(d) {
                    Some(c) if c.breached => format!("{} (breached)", colored(c.score)),
                    Some(c) => colored(c.score),
                    None => "—".to_string(),
                }))
                .collect()
        })
        .collect();
    html_table("Risk Heatmap", &headings, &rows)
}

/// The register as JSON or CSV.
pub fn register(entries: &[RegisterEntryRow], csv: bool) -> String {
    if !csv {
        return pretty(&json!(entries));
    }
    let mut out = "id,department_id,title,category,severity,likelihood,impact,risk_score,status,\
                   owner,due_date,source,created_at"
        .to_string();
    for e in entries {
        let cells = [
            e.id.clone(),
            e.department_id.clone(),
            e.title.clone(),
            e.category.clone(),
            e.severity.clone(),
            e.likelihood.to_string(),
            e.impact.to_string(),
            risk_score(e).to_string(),
            e.status.clone(),
            e.owner.clone().unwrap_or_default(),
            e.due_date.map(|d| d.to_rfc3339()).unwrap_or_default(),
            e.source.clone().unwrap_or_default(),
            e.created_at.to_string(),
        ];
        out.push('\n');
        out.push_str(&cells.map(|c| csv_cell(&c)).join(","));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn text_is_escaped_for_each_format() {
        assert_eq!(
            html("<b>\"R&D\"</b>"),
            "&lt;b&gt;&quot;R&amp;D&quot;&lt;/b&gt;"
        );
        assert_eq!(csv_cell("a,\"b\""), "\"a,\"\"b\"\"\"");
        assert_eq!(csv_cell("plain"), "plain");
        assert_eq!(csv_cell("=1+1"), "'=1+1");
        assert_eq!(csv_cell("@SUM(1,2)"), "\"'@SUM(1,2)\"");
        assert_eq!(md_cell("a|b\nc"), "a\\|b c");
    }

    #[test]
    fn unknown_formats_are_json() {
        assert_eq!(Format::parse(None), Format::Json);
        assert_eq!(Format::parse(Some("pdf")), Format::Json);
        assert_eq!(Format::parse(Some("md")), Format::parse(Some("markdown")));
    }

    #[test]
    fn the_heatmap_table_lines_domains_up() {
        let cell = |department: &str, domain: &str, score: f64, breached| HeatmapCell {
            department_id: department.into(),
            department_name: department.into(),
            domain: domain.into(),
            score,
            threshold: 50.0,
            breached,
        };
        let table = heatmap_table(&[
            cell("<Ops>", "security", 80.0, true),
            cell("Finance", "financial", 10.0, false),
        ]);
        assert!(table.contains("<th>Department</th><th>Financial</th><th>Security</th>"));
        assert!(table.contains("&lt;Ops&gt;</td><td>—</td>"), "{table}");
        assert!(table.contains("80.0</span> (breached)"));
        assert!(heatmap_table(&[]).is_empty());
    }
}
