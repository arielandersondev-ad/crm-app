import { Injectable } from '@nestjs/common';
import {
  FAQ_SUGGESTION_CATEGORIES,
  FaqSuggestion,
  FaqSuggestionCategory,
} from '../../domain/interfaces/faq-suggestion.interface';
import { FaqSuggestionSanitizer } from './faq-suggestion-sanitizer.service';

export class InvalidFaqSuggestionsResponseError extends Error {
  constructor(public readonly validationReason: string) {
    super(
      `La respuesta de IA no contiene sugerencias FAQ válidas: ${validationReason}`,
    );
    this.name = 'InvalidFaqSuggestionsResponseError';
  }
}

const REQUIRED_SUGGESTION_KEYS = [
  'group',
  'sourceQuestionIndexes',
  'question',
  'category',
  'suggestedAnswer',
  'reason',
  'needsHumanAnswer',
  'evidenceCount',
] as const;

export interface DiscardedFaqSuggestion {
  group: number;
  reason: string;
}

export interface FaqSuggestionValidationResult {
  suggestions: FaqSuggestion[];
  discarded: DiscardedFaqSuggestion[];
}

@Injectable()
export class FaqSuggestionResponseValidator {
  constructor(private readonly sanitizer: FaqSuggestionSanitizer) {}

  validate(
    rawResponse: string,
    questionCountOrOccurrences: number | number[],
    authorizedCategories: ReadonlySet<FaqSuggestionCategory>,
  ): FaqSuggestion[] {
    return this.validateDetailed(
      rawResponse,
      questionCountOrOccurrences,
      authorizedCategories,
    ).suggestions;
  }

  /**
   * Los errores estructurales (JSON, claves, índices, categoría) invalidan
   * toda la respuesta. Los errores de contenido (datos sensibles, contenido
   * fuera de temática o respuesta sin fuente autorizada) descartan solo esa
   * sugerencia; si todas resultan descartadas, la respuesta completa se
   * considera inválida. El contenido clínico no se descarta: se marca para
   * revisión prioritaria.
   */
  validateDetailed(
    rawResponse: string,
    questionCountOrOccurrences: number | number[],
    authorizedCategories: ReadonlySet<FaqSuggestionCategory>,
  ): FaqSuggestionValidationResult {
    const questionOccurrences = Array.isArray(questionCountOrOccurrences)
      ? questionCountOrOccurrences
      : new Array(questionCountOrOccurrences).fill(1);
    const questionCount = questionOccurrences.length;
    let parsed: unknown;

    try {
      parsed = JSON.parse(rawResponse) as unknown;
    } catch {
      throw new InvalidFaqSuggestionsResponseError('JSON inválido');
    }

    if (!this.isPlainObject(parsed)) {
      throw new InvalidFaqSuggestionsResponseError(
        'la raíz de la respuesta no es un objeto JSON',
      );
    }

    const topLevelKeys = Object.keys(parsed);
    const parsedSuggestions = parsed.suggestions;
    if (
      topLevelKeys.length !== 1 ||
      topLevelKeys[0] !== 'suggestions' ||
      !Array.isArray(parsedSuggestions) ||
      parsedSuggestions.length > questionCount
    ) {
      throw new InvalidFaqSuggestionsResponseError(
        'la estructura principal o la cantidad de sugerencias es inválida',
      );
    }

    const usedIndexes = new Set<number>();
    const usedGroups = new Set<number>();
    const suggestions: FaqSuggestion[] = [];
    const discarded: DiscardedFaqSuggestion[] = [];

    for (const candidate of parsedSuggestions) {
      if (
        !this.isPlainObject(candidate) ||
        !this.hasOnlyRequiredKeys(candidate)
      ) {
        throw new InvalidFaqSuggestionsResponseError(
          'una sugerencia contiene propiedades faltantes o adicionales',
        );
      }

      const {
        group,
        sourceQuestionIndexes,
        question,
        category,
        suggestedAnswer,
        reason,
        needsHumanAnswer,
      } = candidate;

      if (
        typeof group !== 'number' ||
        !Number.isInteger(group) ||
        group < 1 ||
        usedGroups.has(group) ||
        !Array.isArray(sourceQuestionIndexes) ||
        sourceQuestionIndexes.length === 0 ||
        typeof needsHumanAnswer !== 'boolean' ||
        !this.isNonEmptyText(question, 300) ||
        !this.isNonEmptyText(reason, 1_000) ||
        !this.isAllowedCategory(category)
      ) {
        throw new InvalidFaqSuggestionsResponseError(
          `la sugerencia del grupo ${String(group)} tiene campos estructurales o contenido inválido`,
        );
      }

      usedGroups.add(group);

      const localIndexes = new Set<number>();
      const validatedIndexes: number[] = [];
      let expectedEvidenceCount = 0;
      for (const indexValue of sourceQuestionIndexes) {
        if (
          typeof indexValue !== 'number' ||
          !Number.isInteger(indexValue) ||
          indexValue < 1 ||
          indexValue > questionCount ||
          localIndexes.has(indexValue) ||
          usedIndexes.has(indexValue)
        ) {
          throw new InvalidFaqSuggestionsResponseError(
            `el grupo ${group} contiene un índice inexistente, repetido o ya utilizado`,
          );
        }
        localIndexes.add(indexValue);
        usedIndexes.add(indexValue);
        validatedIndexes.push(indexValue);
        expectedEvidenceCount += questionOccurrences[indexValue - 1] ?? 0;
      }

      let discardReason: string | null = null;
      if (!this.isSafeText(question, 300) || !this.isSafeText(reason, 1_000)) {
        discardReason = `la sugerencia del grupo ${group} contiene datos sensibles o contenido fuera de temática`;
      } else if (
        suggestedAnswer !== null &&
        !this.isSafeText(suggestedAnswer, 2_000)
      ) {
        discardReason = `la respuesta sugerida del grupo ${group} contiene texto no permitido`;
      } else if (
        suggestedAnswer !== null &&
        !authorizedCategories.has(category)
      ) {
        discardReason = `el grupo ${group} propone una respuesta sin una fuente institucional autorizada de la categoría ${category}`;
      }

      if (discardReason !== null) {
        discarded.push({ group, reason: discardReason });
        continue;
      }

      const validatedAnswer =
        typeof suggestedAnswer === 'string' ? suggestedAnswer.trim() : null;

      // El contenido clínico no se descarta: se conserva para que un humano
      // lo revise con prioridad y nunca se publica sin esa revisión.
      const priorityReview = [question, reason, validatedAnswer ?? ''].some(
        (text) => this.sanitizer.containsClinicalContent(text),
      );

      suggestions.push({
        group,
        sourceQuestionIndexes: validatedIndexes,
        question: question.trim(),
        category,
        suggestedAnswer: validatedAnswer,
        reason: reason.trim(),
        needsHumanAnswer:
          validatedAnswer === null || priorityReview ? true : needsHumanAnswer,
        evidenceCount: expectedEvidenceCount,
        priorityReview,
        priorityReviewReason: priorityReview
          ? 'Contiene contenido clínico. Debe ser revisada por un profesional antes de publicarse.'
          : null,
      });
    }

    if (suggestions.length === 0 && discarded.length > 0) {
      throw new InvalidFaqSuggestionsResponseError(
        discarded.map((item) => item.reason).join('; '),
      );
    }

    return { suggestions, discarded };
  }

  private isNonEmptyText(value: unknown, maxLength: number): value is string {
    return (
      typeof value === 'string' &&
      value.trim().length > 0 &&
      value.length <= maxLength
    );
  }

  private hasOnlyRequiredKeys(value: Record<string, unknown>): boolean {
    const keys = Object.keys(value).sort();
    const required = [...REQUIRED_SUGGESTION_KEYS].sort();
    return (
      keys.length === required.length &&
      keys.every((key, index) => key === required[index])
    );
  }

  private isSafeText(value: unknown, maxLength: number): value is string {
    if (
      typeof value !== 'string' ||
      value.trim().length === 0 ||
      value.length > maxLength ||
      this.hasForbiddenControlCharacter(value) ||
      /<\/?[a-z][^>]*>|javascript\s*:|\bon(?:click|load|error|mouseover)\s*=|```/i.test(
        value,
      ) ||
      this.sanitizer.containsSensitiveData(value) ||
      this.sanitizer.containsNonClinicalProhibitedContent(value)
    ) {
      return false;
    }

    return true;
  }

  private isAllowedCategory(value: unknown): value is FaqSuggestionCategory {
    const allowedCategories: readonly string[] = FAQ_SUGGESTION_CATEGORIES;
    return typeof value === 'string' && allowedCategories.includes(value);
  }

  private hasForbiddenControlCharacter(value: string): boolean {
    for (const character of value) {
      const code = character.charCodeAt(0);
      if (code < 32 && code !== 9 && code !== 10 && code !== 13) {
        return true;
      }
    }
    return false;
  }

  private isPlainObject(value: unknown): value is Record<string, unknown> {
    return (
      typeof value === 'object' &&
      value !== null &&
      !Array.isArray(value) &&
      Object.getPrototypeOf(value) === Object.prototype
    );
  }
}
