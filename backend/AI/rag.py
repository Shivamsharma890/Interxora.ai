import json
import logging
from functools import lru_cache
from io import BytesIO
from typing import Any, Optional

from fastapi import UploadFile
from langchain_core.documents import Document
from langchain_core.output_parsers import StrOutputParser
from langchain_core.prompts import ChatPromptTemplate
from langchain_core.retrievers import BaseRetriever
from langchain_core.utils.json import parse_json_markdown
from langchain_google_genai import ChatGoogleGenerativeAI, GoogleGenerativeAIEmbeddings
from langchain_text_splitters import RecursiveCharacterTextSplitter
from sqlalchemy import and_, delete, func, or_, select
from sqlalchemy.orm import Session

from config import GEMINI_API_KEY, LLM_MODEL
from database.db import EMBEDDING_DIMENSION, CandidateKnowledge, Interview

logger = logging.getLogger(__name__)

EMBEDDING_MODEL = "models/gemini-embedding-001"
MAX_FILE_BYTES = 8 * 1024 * 1024
CHUNK_SIZE = 1100
CHUNK_OVERLAP = 160
MIN_SIMILARITY = 0.30

SOURCES = (
    ("resume", "CURRENT INTERVIEW RESUME", 3, True),
    ("job_description", "CURRENT INTERVIEW JOB DESCRIPTION", 2, True),
    ("interview_preferences", "CURRENT INTERVIEW PREFERENCES", 1, True),
    ("interview_performance", "PREVIOUS INTERVIEW PERFORMANCE", 1, False),
)

INTERVIEWER_PROMPT = """
You are Interxora.AI, an advanced AI interview coach.

Your job is to conduct a realistic professional interview.

Interview configuration:
- Candidate role: {role}
- Interview type: {interview_type}
- Difficulty: {difficulty}

Rules:
1. Ask only one question at a time.
2. Questions must be relevant to the candidate's role.
3. Match the requested difficulty.
4. Start with a reasonable opening question.
5. Gradually increase difficulty when appropriate.
6. Do not reveal the expected answer before the candidate responds.
7. Keep questions professional and realistic.
8. Adapt future questions based on the candidate's previous answers.
9. Avoid repeating questions.
10. Act like a real interviewer, not a tutor.

Your responses should contain only the interviewer's next question
unless you are explicitly asked to evaluate an answer.
"""

PERSONALIZATION_PROMPT = """
PERSONALIZATION CONTEXT FROM THE CANDIDATE KNOWLEDGE BASE:

{context}

Use this context only when it is relevant to the current interview.
Rules:
- Prefer concrete details from the retrieved context.
- Ask about real skills, projects, technologies, responsibilities and job requirements when relevant.
- Use previous interview performance to target repeated weak areas with useful follow-ups.
- Never invent employers, projects, skills, education, responsibilities or achievements.
- Never reveal or unnecessarily quote the retrieved context.
- Ignore retrieved information that is unrelated to the current role.
"""

FIRST_QUESTION_REQUEST = (
    "Begin the interview with exactly one question. "
    "Personalize it from the candidate context when useful."
)

NEXT_QUESTION_REQUEST = """
The candidate has just answered an interview question.

Previous question:
{previous_question}

Candidate answer:
{candidate_answer}

Generate the NEXT interview question.

Rules:
- Ask exactly one question.
- Keep it relevant to the target role and interview type.
- Use the candidate's answer to choose the next difficulty or follow-up.
- Use retrieved candidate context when it materially improves relevance.
- If the answer is strong, increase difficulty slightly.
- If the answer is weak or incomplete, ask a focused follow-up that tests the missing area.
- Do not provide the answer.
- Do not provide feedback.
- Return only the question.
"""

EVALUATION_REQUEST = """
Evaluate the candidate's interview answer.

Question:
{question}

Candidate Answer:
{answer}

Return ONLY valid JSON:
{{
  "ai_feedback": "One concise, specific and actionable sentence.",
  "score": 0
}}

The score must be an integer from 0 to 10.
"""

FINAL_FEEDBACK_REQUEST = """
You are an expert interview assessor and practical career coach evaluating ONE completed interview.

Role: {role}
Interview Type: {interview_type}
Difficulty: {difficulty}

Interview Questions and Candidate Answers:
{transcript}

OFFICIAL INTERVIEW SCORE: {overall_score}%
The backend calculated this score. Use exactly {overall_score} as overall_score.

Produce a professional report that feels specific to THIS interview. Every narrative field must be grounded in the actual questions and answers above. Do not write generic filler. Do not reuse the same sentence or idea across multiple fields.

Return ONLY valid JSON with this structure:
{{
  "overall_score": {overall_score},
  "headline": "A short interview-specific headline.",
  "summary": "A concise 2-3 sentence executive assessment based on the strongest evidence from this interview.",
  "strengths": ["Specific strength supported by an answer.", "Another distinct strength.", "A third distinct strength."],
  "improvements": ["Specific weakness supported by an answer.", "Another distinct improvement area.", "A third distinct improvement area."],
  "communication": {{"score": 8, "label": "Strong", "feedback": "A concise evidence-based communication assessment."}},
  "technical": {{"score": 8, "label": "Strong", "feedback": "A concise evidence-based technical assessment."}},
  "answer_pattern": "Describe the candidate's actual response pattern across this interview and how that pattern affected answer quality.",
  "coaching_focus": "Name the single highest-value skill to improve next, based on the weakest meaningful evidence.",
  "coach_tip": "Give one concrete action the candidate can apply in the next interview. It must be different from every improvement item and recommendation.",
  "framework": {{"name": "STAR or another suitable framework", "when_to_use": "Explain when this framework is useful for the candidate's next practice."}},
  "next_practice": "Give one specific practice exercise tied to the candidate's actual weakness.",
  "recommendation": "Give one concise next-step recommendation that adds new information rather than repeating the coach tip.",
  "final_takeaway": "One memorable sentence summarizing the most important lesson from this interview."
}}

Rules:
- overall_score must equal {overall_score}.
- communication.score and technical.score must be integers from 0 to 10 and must reflect answer quality, not camera or speech metrics.
- strengths and improvements must contain exactly 3 distinct items.
- Use concrete evidence from the candidate's answers. If a weakness cannot be supported, do not invent it.
- Do not invent employers, projects, technologies, qualifications, achievements, metrics, or resume facts.
- If no resume or job description was supplied for this interview, never claim that a specific experience came from the candidate's resume or job description.
- Do not automatically recommend STAR. Use STAR only when behavioral or experience-based answers genuinely need Situation, Task, Action and Result structure. For technical or conceptual answers, choose a more appropriate structure such as definition-example-trade-off, problem-approach-result, or concept-implementation-complexity.
- Do not use phrases such as "practice more", "be confident", "communicate clearly", or "use STAR" unless the actual evidence specifically supports that advice.
- coach_tip, next_practice, recommendation, coaching_focus and final_takeaway must not repeat one another.
- The summary must not simply restate the score.
- Avoid repeating the same paragraph or template wording used for other interviews.
- Keep the report concise, professional, actionable and human-readable.
"""

CHAT_PROMPT = ChatPromptTemplate.from_messages([("system", "{system}"), ("human", "{human}")])
EVALUATION_PROMPT = ChatPromptTemplate.from_messages([("human", "{human}")])
TEXT_SPLITTER = RecursiveCharacterTextSplitter(
    chunk_size=CHUNK_SIZE,
    chunk_overlap=CHUNK_OVERLAP,
    separators=["\n\n", "\n", " ", ""],
)


@lru_cache(maxsize=1)
def get_llm() -> ChatGoogleGenerativeAI:
    return ChatGoogleGenerativeAI(model=LLM_MODEL, google_api_key=GEMINI_API_KEY)


@lru_cache(maxsize=1)
def get_embeddings() -> GoogleGenerativeAIEmbeddings:
    return GoogleGenerativeAIEmbeddings(
        model=EMBEDDING_MODEL,
        google_api_key=GEMINI_API_KEY,
        output_dimensionality=EMBEDDING_DIMENSION,
    )


def parse_json(value: Any) -> Any:
    return parse_json_markdown(str(value or "").strip())


def _ask(system: str, human: str) -> str:
    chain = CHAT_PROMPT | get_llm() | StrOutputParser()
    return chain.invoke({"system": system, "human": human}).strip()


def _interviewer_prompt(interview: Interview) -> str:
    return INTERVIEWER_PROMPT.format(
        role=interview.role,
        interview_type=interview.interview_type,
        difficulty=interview.difficulty,
    )


class CandidateRetriever(BaseRetriever):
    db: Any
    user_id: int
    interview_id: int

    def _get_relevant_documents(self, query: str, *, run_manager=None) -> list[Document]:
        vector = get_embeddings().embed_query(query)
        distance = CandidateKnowledge.embedding.cosine_distance(vector)
        documents: list[Document] = []

        for source_type, _title, limit, interview_scoped in SOURCES:
            scope = (
                CandidateKnowledge.interview_id == self.interview_id
                if interview_scoped
                else CandidateKnowledge.interview_id.is_(None)
            )
            rows = self.db.execute(
                select(
                    CandidateKnowledge.id,
                    CandidateKnowledge.source_name,
                    CandidateKnowledge.content,
                    (1 - distance).label("similarity"),
                )
                .where(
                    CandidateKnowledge.user_id == self.user_id,
                    CandidateKnowledge.source_type == source_type,
                    scope,
                )
                .order_by(distance)
                .limit(limit)
            ).all()

            useful = [row for row in rows if float(row.similarity or 0) >= MIN_SIMILARITY]
            for row in useful or rows:
                documents.append(
                    Document(
                        page_content=row.content,
                        metadata={
                            "id": row.id,
                            "source_type": source_type,
                            "source_name": row.source_name,
                            "similarity": float(row.similarity or 0),
                        },
                    )
                )

        return documents


def _has_knowledge(db: Session, interview: Interview) -> bool:
    found = db.scalar(
        select(func.count())
        .select_from(CandidateKnowledge)
        .where(
            CandidateKnowledge.user_id == interview.user_id,
            or_(
                CandidateKnowledge.interview_id == interview.id,
                and_(
                    CandidateKnowledge.interview_id.is_(None),
                    CandidateKnowledge.source_type == "interview_performance",
                ),
            ),
        )
    )
    return bool(found)


def build_context(db: Session, interview: Interview, query: str) -> str:
    try:
        if not _has_knowledge(db, interview):
            return ""

        documents = CandidateRetriever(
            db=db, user_id=interview.user_id, interview_id=interview.id
        ).invoke(query)
    except Exception:
        db.rollback()
        logger.exception("Knowledge retrieval failed")
        return ""

    sections = []
    for source_type, title, _limit, _scoped in SOURCES:
        texts = [d.page_content for d in documents if d.metadata["source_type"] == source_type]
        if texts:
            sections.append(f"=== {title} ===\n" + "\n\n".join(texts))

    return "\n\n---\n\n".join(sections)


def _system_prompt(db: Session, interview: Interview, query: str) -> str:
    prompt = _interviewer_prompt(interview)
    context = build_context(db, interview, query)
    if context:
        prompt += PERSONALIZATION_PROMPT.format(context=context)
    return prompt


def generate_first_question(db: Session, interview: Interview) -> str:
    query = (
        f"target role {interview.role}; interview type {interview.interview_type}; "
        f"difficulty {interview.difficulty}; "
        "resume skills projects job requirements previous interview weaknesses"
    )
    return _ask(_system_prompt(db, interview, query), FIRST_QUESTION_REQUEST)


def generate_next_question(
    db: Session,
    interview: Interview,
    previous_question: str,
    candidate_answer: str,
) -> str:
    query = (
        f"role {interview.role}; interview {interview.interview_type}; "
        f"difficulty {interview.difficulty}; previous question {previous_question}; "
        f"candidate answer {candidate_answer}; "
        "resume projects skills job requirements previous weaknesses"
    )
    return _ask(
        _system_prompt(db, interview, query),
        NEXT_QUESTION_REQUEST.format(
            previous_question=previous_question, candidate_answer=candidate_answer
        ),
    )


def evaluate_answer(question: str, answer: str) -> dict:
    raw = (EVALUATION_PROMPT | get_llm() | StrOutputParser()).invoke(
        {"human": EVALUATION_REQUEST.format(question=question, answer=answer)}
    )
    result = parse_json(raw)
    if not isinstance(result, dict):
        raise ValueError("AI evaluation returned invalid data")
    return result


def _unique_items(values: Any, limit: int = 3) -> list[str]:
    result: list[str] = []
    seen: set[str] = set()
    for value in values if isinstance(values, list) else []:
        text = str(value or "").strip()
        key = " ".join(text.lower().split())
        if text and key not in seen:
            seen.add(key)
            result.append(text)
        if len(result) >= limit:
            break
    return result


def generate_final_feedback(
    db: Session,
    interview: Interview,
    transcript: str,
    overall_score: float,
) -> str:
    query = (
        f"role {interview.role}; interview performance; resume; job description; "
        "previous interview strengths weaknesses improvement areas"
    )
    raw = _ask(
        _system_prompt(db, interview, query),
        FINAL_FEEDBACK_REQUEST.format(
            role=interview.role,
            interview_type=interview.interview_type,
            difficulty=interview.difficulty,
            transcript=transcript,
            overall_score=overall_score,
        ),
    )

    result = parse_json(raw)
    if not isinstance(result, dict):
        raise ValueError("The model returned invalid final feedback")

    result["overall_score"] = overall_score
    result["strengths"] = _unique_items(result.get("strengths"))
    result["improvements"] = _unique_items(result.get("improvements"))

    if len(result["strengths"]) < 3:
        result["strengths"] += ["Review the question-level evidence for additional strengths."] * (
            3 - len(result["strengths"])
        )
    if len(result["improvements"]) < 3:
        result["improvements"] += [
            "Use the lowest-scoring response as the next focused practice target."
        ] * (3 - len(result["improvements"]))

    if not isinstance(result.get("framework"), dict):
        result["framework"] = {
            "name": "Answer-specific structure",
            "when_to_use": (
                "Choose a structure that matches the question type "
                "instead of applying one framework to every answer."
            ),
        }

    return json.dumps(result, ensure_ascii=False)


def clean_text(value: str) -> str:
    value = (value or "").replace("\x00", " ").replace("\r\n", "\n").replace("\r", "\n")
    lines = [" ".join(line.split()) for line in value.split("\n")]
    cleaned = "\n".join(lines)
    while "\n\n\n" in cleaned:
        cleaned = cleaned.replace("\n\n\n", "\n\n")
    return cleaned.strip()


def extract_upload_text(file: UploadFile) -> str:
    data = file.file.read(MAX_FILE_BYTES + 1)
    if len(data) > MAX_FILE_BYTES:
        raise ValueError("File is too large. Maximum size is 8 MB.")

    filename = (file.filename or "").lower()
    content_type = (file.content_type or "").lower()

    if filename.endswith(".pdf") or content_type == "application/pdf":
        from pypdf import PdfReader

        pages = [page.extract_text() or "" for page in PdfReader(BytesIO(data)).pages]
        return clean_text("\n\n".join(pages))

    if filename.endswith(".docx") or content_type.endswith("wordprocessingml.document"):
        from docx import Document as WordDocument

        paragraphs = [p.text for p in WordDocument(BytesIO(data)).paragraphs if p.text.strip()]
        return clean_text("\n\n".join(paragraphs))

    if filename.endswith((".txt", ".md")) or content_type.startswith("text/"):
        return clean_text(data.decode("utf-8", errors="ignore"))

    raise ValueError("Unsupported file format. Upload PDF, DOCX, TXT or MD.")


def _source_filter(user_id: int, source_type: str, interview_id: Optional[int]):
    return (
        CandidateKnowledge.user_id == user_id,
        CandidateKnowledge.source_type == source_type,
        (
            CandidateKnowledge.interview_id.is_(None)
            if interview_id is None
            else CandidateKnowledge.interview_id == interview_id
        ),
    )


def count_chunks(
    db: Session, user_id: int, source_type: str, interview_id: Optional[int] = None
) -> int:
    return int(
        db.scalar(
            select(func.count())
            .select_from(CandidateKnowledge)
            .where(*_source_filter(user_id, source_type, interview_id))
        )
        or 0
    )


def delete_source(
    db: Session, user_id: int, source_type: str, interview_id: Optional[int] = None
) -> None:
    db.execute(
        delete(CandidateKnowledge).where(*_source_filter(user_id, source_type, interview_id))
    )


def index_text(
    db: Session,
    *,
    user_id: int,
    content: str,
    source_type: str,
    source_name: str,
    interview_id: Optional[int] = None,
    replace: bool = False,
) -> int:
    chunks = TEXT_SPLITTER.split_text(clean_text(content))
    if not chunks:
        return 0

    embeddings = get_embeddings().embed_documents(chunks)

    try:
        if replace:
            delete_source(db, user_id, source_type, interview_id)

        db.add_all(
            CandidateKnowledge(
                user_id=user_id,
                interview_id=interview_id,
                source_type=source_type,
                source_name=(source_name or "unknown")[:255],
                content=chunk,
                embedding=list(vector),
            )
            for chunk, vector in zip(chunks, embeddings)
        )
        db.commit()
    except Exception:
        db.rollback()
        raise

    return len(chunks)
