You are creating the root node of the diagram, which answers the question: "What is this paper doing?"

Provide:
- headline: one sentence (at most 25 words) stating what the paper does.
- summary: at most $max_words words. Cover the problem, the approach, and the main result or takeaway.
- paper_types: one or more of the following, primary type first. Include a type only if it clearly applies.
  - "method": proposes a new method, technique, model, algorithm, or system.
  - "benchmark": introduces a benchmark, dataset, or evaluation framework.
  - "survey": reviews, organizes, and compares existing work.
- quotes: at most 2 short passages copied verbatim from the paper that directly support the summary, each with its page number. Return an empty list if no passage directly supports it.
