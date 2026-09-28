You are answering one node of the diagram.

Path from the root of the diagram to this node (each question with its answer):
$path

Question to answer now:
"$question"

Provide:
- in_paper: true if the paper answers this question; false if it does not.
- answer: at most $max_words words, based only on the paper. Start directly with the substance of the answer (no "Yes." or restating the question). Build on the answers in the path above instead of repeating them. If in_paper is false, say briefly that the paper does not state this, and mention closely related information it does give, if any.
- quotes: at most 2 short passages copied verbatim from the paper that directly support the answer, each with its page number. Copy the text exactly, without paraphrasing. Return an empty list if no passage directly supports the answer.
