import functools
import math
from typing import Dict, Iterable, List

import numpy as np
from fastembed import TextEmbedding

from app.core.config import settings


@functools.lru_cache(maxsize=1)
def _get_embedder() -> TextEmbedding:
    return TextEmbedding(model_name=settings.EMBEDDING_MODEL)


def embed_texts(texts: Iterable[str]) -> List[List[float]]:
    items = [t if (t and t.strip()) else " " for t in texts]
    if not items:
        return []
    vectors = list(_get_embedder().embed(items))
    normalized: List[List[float]] = []
    for vec in vectors:
        arr = np.asarray(vec, dtype=np.float32)
        norm = float(np.linalg.norm(arr))
        if norm > 0.0:
            arr = arr / norm
        normalized.append([float(x) for x in arr.tolist()])
    return normalized


def embed_query(text: str) -> List[float]:
    return embed_texts([text])[0]


def cosine_similarity(vec_a: List[float], vec_b: List[float]) -> float:
    dot = sum(a * b for a, b in zip(vec_a, vec_b))
    norm_a = math.sqrt(sum(a * a for a in vec_a))
    norm_b = math.sqrt(sum(b * b for b in vec_b))
    if norm_a == 0.0 or norm_b == 0.0:
        return 0.0
    return dot / (norm_a * norm_b)


def compute_rerank_score(
    query: str,
    candidate_text: str,
    semantic_score: float,
    bm25_score: float,
    rrf_score: float,
) -> float:
    """Multi-signal candidate reranker combining semantic similarity, BM25 rank, and exact phrase/token overlap."""
    q_terms = [t for t in query.lower().split() if len(t) > 2]
    text_lower = candidate_text.lower()
    if q_terms:
        exact_hits = sum(1 for t in q_terms if t in text_lower)
        coverage = exact_hits / len(q_terms)
    else:
        coverage = 0.0
    bigram_bonus = 0.08 if len(q_terms) >= 2 and " ".join(q_terms[:2]) in text_lower else 0.0
    bm25_norm = min(1.0, bm25_score / (bm25_score + 0.5)) if bm25_score > 0 else 0.0
    rrf_norm = min(1.0, rrf_score * 30.0)
    combined = (0.48 * max(0.0, semantic_score)) + (0.24 * bm25_norm) + (0.16 * rrf_norm) + (0.12 * coverage) + bigram_bonus
    return round(min(1.0, combined), 4)
