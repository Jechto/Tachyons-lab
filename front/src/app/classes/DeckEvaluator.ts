import { SupportCard } from "./SupportCard";
import { TrainingData } from "../config/trainingData";
import { StatsDict, HintResult } from "../types/cardTypes";
import { isSupportCardAllowedInScenario } from "../config/supportCardScenarios";

interface CardAppearance {
    card: SupportCard;
    index: number;
    cardType: string;
    rainbowSpecialty: number; // Probability of appearing on specialty training when bonded
    offSpecialty: number; // Probability of appearing on off-specialty training
}

interface TrainingCombination {
    cards: CardAppearance[];
    probability: number;
}

export class DeckEvaluator {
    private static readonly typeToIndex: Record<string, number> = {
        Speed: 0,
        Stamina: 1,
        Power: 2,
        Guts: 3,
        Intelligence: 4,
    };

    // Energy-economy constants used to compute the per-deck rest budget (see
    // evaluateStats). Tunable; prior behaviour assumed a flat 3 rests for
    // every deck regardless of how energy-expensive its facility mix was.
    /** Starting energy at the beginning of the career. */
    private static readonly ENERGY_START = 100;

    // Rest recovery is a discrete RNG, not a flat +50. The per-rest energy
    // gain rolls on this distribution (verified in-game odds):
    //   +30 with 12.5%   ·   +50 with 62.5%   ·   +70 with 25%
    // Mean μ = 52.5, E[X²] = 2900 → Var = 143.75 (σ ≈ 11.99). The career total
    // rest recovery is a sum over R rest turns, so its std scales as σ·√R
    // (CLT). We use the mean for the median run and the p99 total recovery
    // for the "top 1% run" — see the rest-RNG variance injection near the end
    // of evaluateStats, which feeds StatDistributionBand's outer tails.
    private static readonly REST_REGEN_MEAN = 52.5;
    private static readonly REST_REGEN_VAR = 143.75;
    private static readonly Z_99 = 2.326;
    /** Order of stats in the careerVariance[0..5] / totalStatsGained tuple. */
    private static readonly CAREER_STAT_KEYS = [
        "Speed", "Stamina", "Power", "Guts", "Wit", "Skill Points",
    ] as const;

    public deck: SupportCard[] = [];
    public manualDistribution: number[] | null = null;
    // Career per-stat variance (E[g^2] - E[g]^2 summed across independent
    // training turns). Populated by evaluateStats; callers can read it via
    // getVariance() right after a call. Null until the first evaluateStats.
    private lastVariance: StatsDict | null = null;

    constructor() {
        this.deck = [];
    }

    public getVariance(): StatsDict | null {
        return this.lastVariance;
    }

    public setManualDistribution(distribution: number[] | null): void {
        this.manualDistribution = distribution;
    }

    public addCard(card: SupportCard): void {
        this.deck.push(card);
    }

    public getTrainingDistribution(scenarioName: string = "URA"): number[] {
        if (this.manualDistribution) {
            return this.manualDistribution;
        }

        // Baseline weight applied equally to every training type, so that even
        // with high Specialty Priority a deck doesn't tunnel onto one type.
        // Configurable per-scenario via TrainingData.getBaselineTrainingWeight.
        const baselineWeight =
            TrainingData.getBaselineTrainingWeight(scenarioName);
        const trainingDistribution = [
            baselineWeight,
            baselineWeight,
            baselineWeight,
            baselineWeight,
            baselineWeight,
        ];

        for (const card of this.deck) {
            const idx = DeckEvaluator.typeToIndex[card.cardType.type];
            if (idx !== undefined) {
                trainingDistribution[idx] +=
                    (card.cardBonus["Specialty Priority"] !== -1
                        ? card.cardBonus["Specialty Priority"] || 0
                        : 0) / 100;
            }
        }

        // Normalize
        const total = trainingDistribution.reduce((sum, val) => sum + val, 0);
        let normalizedDistribution: number[];
        if (total !== 0) {
            normalizedDistribution = trainingDistribution.map((x) => x / total);
        } else {
            normalizedDistribution = [0.2, 0.2, 0.2, 0.2, 0.2];
        }

        // Cap at the scenario's max training percentage. Defaults to 50% for
        // scenarios without an explicit cap (legacy behaviour). Grand Live sets
        // a lower cap because its cardBuff inflates Specialty Priority and a
        // 2–3 SSR stack will otherwise tunnel onto one facility.
        const maxTrainingPercentage = TrainingData.getMaxTrainingPercentage(scenarioName);
        // Per-scenario minimum share for any non-capped type. Without a floor,
        // the excess from the capped type is redistributed proportionally to
        // current weight — so a deck with 2 Wit SSRs absorbs ~all of Speed's
        // excess into Wit, while Sta/Pwr/Gut stay starving at ~6%, far below
        // real play where players spread odd turns to balance caps. Grand Live
        // sets 0.10; default 0 preserves legacy behaviour for URA/MANT/Unity.
        const minTrainingPercentage = TrainingData.getMinTrainingPercentage(scenarioName);
        const maxValue = Math.max(...normalizedDistribution);
        if (maxValue > maxTrainingPercentage) {
            const maxIndex = normalizedDistribution.indexOf(maxValue);
            const excess = maxValue - maxTrainingPercentage;
            normalizedDistribution[maxIndex] = maxTrainingPercentage;

            // Step 1: top up any non-capped type below the floor, drawing from
            // the excess. Each type below `minTrainingPercentage` is lifted to
            // the floor before any proportional redistribution happens.
            let remainingExcess = excess;
            if (minTrainingPercentage > 0) {
                for (let i = 0; i < normalizedDistribution.length; i++) {
                    if (i === maxIndex) continue;
                    if (normalizedDistribution[i] < minTrainingPercentage) {
                        const needed = minTrainingPercentage - normalizedDistribution[i];
                        const applied = Math.min(needed, remainingExcess);
                        normalizedDistribution[i] += applied;
                        remainingExcess -= applied;
                        if (remainingExcess <= 0) break;
                    }
                }
            }

            // Step 2: redistribute whatever excess remains proportionally to
            // non-capped types already at/above the floor.
            const remainingSum = normalizedDistribution.reduce((sum, val, idx) =>
                idx === maxIndex ? sum : sum + val, 0);

            if (remainingSum > 0 && remainingExcess > 0) {
                for (let i = 0; i < normalizedDistribution.length; i++) {
                    if (i !== maxIndex) {
                        normalizedDistribution[i] += remainingExcess * (normalizedDistribution[i] / remainingSum);
                    }
                }
            } else if (remainingSum <= 0 && remainingExcess > 0) {
                const redistributed = remainingExcess / (normalizedDistribution.length - 1);
                for (let i = 0; i < normalizedDistribution.length; i++) {
                    if (i !== maxIndex) {
                        normalizedDistribution[i] += redistributed;
                    }
                }
            }
        }

        return normalizedDistribution;
    }

    /**
     * Generate all possible combinations of cards (power set)
     */
    private getCombinations(cards: CardAppearance[], minLength: number = 0): CardAppearance[][] {
        const combinations: CardAppearance[][] = [];
        const count = Math.pow(2, cards.length);

        for (let i = 0; i < count; i++) {
            const temp: CardAppearance[] = [];
            for (let j = 0; j < cards.length; j++) {
                if (i & Math.pow(2, j)) {
                    temp.push(cards[j]);
                }
            }
            if (temp.length >= minLength) {
                combinations.push(temp);
            }
        }

        return combinations;
    }

    /**
     * Calculate the probability of a specific combination appearing at a training
     */
    private calculateCombinationProbability(
        combination: CardAppearance[],
        allCards: CardAppearance[],
        trainingType: string
    ): number {
        // Probability that all cards in combination appear
        let probability = 1.0;
        for (const card of combination) {
            if (card.cardType === trainingType) {
                probability *= card.rainbowSpecialty;
            } else {
                probability *= card.offSpecialty;
            }
        }

        // Probability that all other cards DON'T appear
        const otherCards = allCards.filter(
            (c) => !combination.some((d) => c.index === d.index)
        );
        for (const card of otherCards) {
            if (card.cardType === trainingType) {
                probability *= (1 - card.rainbowSpecialty);
            } else {
                probability *= (1 - card.offSpecialty);
            }
        }

        return probability;
    }

    /**
     * Calculate stat gains for a specific training session with a combination of cards
     */
    private calculateTrainingGains(
        baseStats: number[], // [Speed, Stamina, Power, Guts, Wit, SkillPts]
        cards: CardAppearance[],
        facilitySupportCard: SupportCard | null, // The card being evaluated
        trainingType: string,
        isBonded: boolean,
        scenarioName: string,
        facilityMultiplier: number,
        moodBonus: number,
    ): number[] {
        const gains = [0, 0, 0, 0, 0, 0]; // Speed, Stamina, Power, Guts, Wit, SkillPts

        if (!facilitySupportCard) {
            return gains;
        }

        // Scenario-granted progressive Friendship Bonus that applies to all cards
        // (e.g. Grand Concert's Concert Bonuses), in percentage points. Added to
        // each card's own Friendship Bonus so decks stacked with friendship cards
        // benefit more. Cards without a Friendship Bonus (cardBonus === -1) are
        // skipped at the consumption sites below.
        const cardBuffFriendship = TrainingData.getCardBuffs(scenarioName)["Friendship Bonus"];

        // Base training effectiveness (starts at 1.0, individual card TEs added below)
        let trainingEffectiveness = 1.0;
        let friendshipBonus = 1.0;
        let moodEffect = 1.0;

        // Stat bonuses from all cards appearing
        const statBonuses = [0, 0, 0, 0, 0, 0];
        
        // Add the facility card's bonuses
        statBonuses[0] += facilitySupportCard.cardBonus["Speed Bonus"] !== -1 ? facilitySupportCard.cardBonus["Speed Bonus"] || 0 : 0;
        statBonuses[1] += facilitySupportCard.cardBonus["Stamina Bonus"] !== -1 ? facilitySupportCard.cardBonus["Stamina Bonus"] || 0 : 0;
        statBonuses[2] += facilitySupportCard.cardBonus["Power Bonus"] !== -1 ? facilitySupportCard.cardBonus["Power Bonus"] || 0 : 0;
        statBonuses[3] += facilitySupportCard.cardBonus["Guts Bonus"] !== -1 ? facilitySupportCard.cardBonus["Guts Bonus"] || 0 : 0;
        statBonuses[4] += facilitySupportCard.cardBonus["Wit Bonus"] !== -1 ? facilitySupportCard.cardBonus["Wit Bonus"] || 0 : 0;

        trainingEffectiveness += (facilitySupportCard.cardBonus["Training Effectiveness"] !== -1 
            ? facilitySupportCard.cardBonus["Training Effectiveness"] || 0 
            : 0) / 100;

        if (isBonded) {
            friendshipBonus += (facilitySupportCard.cardBonus["Friendship Bonus"] !== -1
                ? (facilitySupportCard.cardBonus["Friendship Bonus"] || 0) + cardBuffFriendship
                : 0) / 100;
            moodEffect += (facilitySupportCard.cardBonus["Mood Effect"] !== -1 
                ? facilitySupportCard.cardBonus["Mood Effect"] || 0 
                : 0) / 100;
        }

        // Add bonuses from cards in the combination
        for (const cardAppearance of cards) {
            const card = cardAppearance.card;
            statBonuses[0] += card.cardBonus["Speed Bonus"] !== -1 ? card.cardBonus["Speed Bonus"] || 0 : 0;
            statBonuses[1] += card.cardBonus["Stamina Bonus"] !== -1 ? card.cardBonus["Stamina Bonus"] || 0 : 0;
            statBonuses[2] += card.cardBonus["Power Bonus"] !== -1 ? card.cardBonus["Power Bonus"] || 0 : 0;
            statBonuses[3] += card.cardBonus["Guts Bonus"] !== -1 ? card.cardBonus["Guts Bonus"] || 0 : 0;
            statBonuses[4] += card.cardBonus["Wit Bonus"] !== -1 ? card.cardBonus["Wit Bonus"] || 0 : 0;

            trainingEffectiveness += (card.cardBonus["Training Effectiveness"] !== -1 
                ? card.cardBonus["Training Effectiveness"] || 0 
                : 0) / 100;

            if (isBonded && card.cardType.type === trainingType) {
                friendshipBonus *= 1 + ((card.cardBonus["Friendship Bonus"] !== -1
                    ? (card.cardBonus["Friendship Bonus"] || 0) + cardBuffFriendship
                    : 0) / 100);
                moodEffect += (card.cardBonus["Mood Effect"] !== -1 
                    ? card.cardBonus["Mood Effect"] || 0 
                    : 0) / 100;
            }
        }

        // Crowd bonus: 5% per card appearing (including the facility card)
        const crowdBonus = 1.0 + (0.05 * (cards.length + 1));

        // Calculate gains for each stat (capped at 100 per training)
        // Mood effect modifies the mood bonus: finalMood = 1 + (moodBonus - 1) * moodEffect
        const finalMoodMultiplier = 1 + ((moodBonus - 1) * moodEffect);
        
        for (let i = 0; i < 5; i++) {
            const baseStat = baseStats[i] + statBonuses[i];
            const calculatedGain = Math.floor(
                baseStat *
                finalMoodMultiplier *
                facilityMultiplier *
                trainingEffectiveness *
                friendshipBonus *
                crowdBonus
            );
            gains[i] = calculatedGain;
        }

        // Skill points (if applicable, not capped)
        if (baseStats[5]) {
            gains[5] = Math.floor(
                (baseStats[5] + statBonuses[5]) *
                finalMoodMultiplier *
                facilityMultiplier *
                trainingEffectiveness *
                crowdBonus
            );
        }

        return gains;
    }

    public evaluateStats(
        scenarioName: string = "URA",
        averageMoodBonus: number = 20,
        optionalRaces: {G1: number, G2or3: number, PreOPorOP: number} = {G1: 0, G2or3: 0, PreOPorOP: 0},
        debug: boolean = false,
    ): StatsDict {
        const trainingDistribution = this.getTrainingDistribution(scenarioName);
        const forcedRaces = TrainingData.getForcedRaces(scenarioName);

        const totalStatsGained: StatsDict = {
            Speed: 0,
            Stamina: 0,
            Power: 0,
            Guts: 0,
            Wit: 0,
            "Skill Points": 0,
        };

        // Per-stat career variance accumulator. Career variance = sum_t Var_t(g)
        // (turns are treated as independent PMFs). Indices follow the
        // [Speed, Stamina, Power, Guts, Wit, SkillPts] order used throughout.
        const careerVariance = [0, 0, 0, 0, 0, 0];
        // Reset lastVariance so a stale value can't leak in if evaluateStats
        // returns early on an exception path.
        this.lastVariance = null;

        const wisdom = TrainingData.getWisdomBonuses(scenarioName);
        let eventEffectiveness = wisdom?.eventEffectiveness ?? 0;
        let eventRecovery = 0;
        let energyCostReduction = 0; // summed as a fraction (cardBonus/100)
        let flatEnergyCostReduction = 0; // flat magnitude (e.g. Light Hello -30); not a fraction
        let raceBonus = 0;

        const totalOptionalRaces = optionalRaces.G1 + optionalRaces.G2or3 + optionalRaces.PreOPorOP;
        // Total playable turns before rests are subtracted. The number of rests
        // is now derived from the deck's energy economy below (was a flat -3).
        const totalPlayableTurns = 72 + 6 - forcedRaces - totalOptionalRaces;

        // Prepare card appearances with specialty rates
        const cardAppearances: CardAppearance[] = [];
        
        for (let i = 0; i < this.deck.length; i++) {
            const card = this.deck[i];
            
            // Check if support card is allowed in this scenario
            if (!isSupportCardAllowedInScenario(card.id.toString(), scenarioName)) {
                continue; // Skip cards not allowed in this scenario
            }
            
            // Skip Support and Unknown card types - they don't appear at training facilities
            if (
                card.cardType.type === "Support" ||
                card.cardType.type === "Unknown"
            ) {
                // Still add their event stats and initial stats below
                // Add event stats
                totalStatsGained.Speed += (card.eventsStatReward.Speed || 0) * (1 + eventEffectiveness);
                totalStatsGained.Stamina += (card.eventsStatReward.Stamina || 0) * (1 + eventEffectiveness);
                totalStatsGained.Power += (card.eventsStatReward.Power || 0) * (1 + eventEffectiveness);
                totalStatsGained.Guts += (card.eventsStatReward.Guts || 0) * (1 + eventEffectiveness);
                totalStatsGained.Wit! += (card.eventsStatReward.Wit || 0) * (1 + eventEffectiveness);
                totalStatsGained["Skill Points"]! += (card.eventsStatReward.Potential || 0) * (1 + eventEffectiveness);

                // Add initial stats
                if (card.cardBonus["Initial Speed"] !== -1) {
                    totalStatsGained.Speed += card.cardBonus["Initial Speed"];
                }
                if (card.cardBonus["Initial Stamina"] !== -1) {
                    totalStatsGained.Stamina += card.cardBonus["Initial Stamina"];
                }
                if (card.cardBonus["Initial Power"] !== -1) {
                    totalStatsGained.Power += card.cardBonus["Initial Power"];
                }
                if (card.cardBonus["Initial Guts"] !== -1) {
                    totalStatsGained.Guts += card.cardBonus["Initial Guts"];
                }
                if (card.cardBonus["Initial Wit"] !== -1) {
                    totalStatsGained.Wit! += card.cardBonus["Initial Wit"];
                }

eventEffectiveness += (card.cardBonus["Event Effectiveness"] !== -1
                ? card.cardBonus["Event Effectiveness"] || 0
                : 0) / 100;
            eventRecovery += (card.cardBonus["Event Recovery"] !== -1
                ? card.cardBonus["Event Recovery"] || 0
                : 0) / 100;
            energyCostReduction += (card.cardBonus["Energy Cost Reduction"] !== -1
                ? card.cardBonus["Energy Cost Reduction"] || 0
                : 0) / 100;
            raceBonus += (card.cardBonus["Race Bonus"] !== -1
                ? card.cardBonus["Race Bonus"] || 0
                : 0) / 100;
            // Flat (Light Hello-type) reduction: not summed as a fraction —
            // the magnitude (e.g. 30) is consumed directly in the energy
            // budget below. Tracked separately so it doesn't double-count
            // with the percentage `energyCostReduction`.
            if (
                card.cardBonus["Flat Energy Cost Reduction (Friendship Training)"] !== -1
            ) {
                const v = card.cardBonus["Flat Energy Cost Reduction (Friendship Training)"] || 0;
                if (v > flatEnergyCostReduction) flatEnergyCostReduction = v;
            }

            continue; // Skip adding to cardAppearances
            }

            // Calculate specialty rates. Apply any scenario-granted progressive
            // Speciality Priority bonus (e.g. Grand Concert Concert Bonuses) to the
            // card's own value, but only when the card actually has a specialty
            // priority (cardBonus === -1 means the stat is not applicable, e.g.
            // friend/group cards that don't appear on specialty training).
            const cardSpecialty = card.cardBonus["Specialty Priority"];
            const cardBuffSpecialty = TrainingData.getCardBuffs(scenarioName)["Specialty Priority"];
            const specialtyRate = cardSpecialty !== -1
                ? (cardSpecialty || 0) + cardBuffSpecialty
                : 0;
            
            // Total weight = (100 + specialtyPriority) + 4*100 + 50 = 550 + specialtyPriority
            // Specialty:    (100 + specialtyPriority) / (550 + specialtyPriority) ~18% base
            // Off-specialty: 100 / (550 + specialtyPriority)
            // No appearance:  50 / (550 + specialtyPriority)
            const totalWeight = 550 + specialtyRate;
            const rainbowSpecialty = (100 + specialtyRate) / totalWeight;
            const offSpecialty = 100 / totalWeight;

            cardAppearances.push({
                card: card,
                index: i,
                cardType: card.cardType.type,
                rainbowSpecialty: rainbowSpecialty,
                offSpecialty: offSpecialty,
            });

            // Add event stats
            totalStatsGained.Speed += (card.eventsStatReward.Speed || 0) * (1 + eventEffectiveness);
            totalStatsGained.Stamina += (card.eventsStatReward.Stamina || 0) * (1 + eventEffectiveness);
            totalStatsGained.Power += (card.eventsStatReward.Power || 0) * (1 + eventEffectiveness);
            totalStatsGained.Guts += (card.eventsStatReward.Guts || 0) * (1 + eventEffectiveness);
            totalStatsGained.Wit! += (card.eventsStatReward.Wit || 0) * (1 + eventEffectiveness);
            totalStatsGained["Skill Points"]! += (card.eventsStatReward.Potential || 0) * (1 + eventEffectiveness);

            // Add initial stats
            if (card.cardBonus["Initial Speed"] !== -1) {
                totalStatsGained.Speed += card.cardBonus["Initial Speed"];
            }
            if (card.cardBonus["Initial Stamina"] !== -1) {
                totalStatsGained.Stamina += card.cardBonus["Initial Stamina"];
            }
            if (card.cardBonus["Initial Power"] !== -1) {
                totalStatsGained.Power += card.cardBonus["Initial Power"];
            }
            if (card.cardBonus["Initial Guts"] !== -1) {
                totalStatsGained.Guts += card.cardBonus["Initial Guts"];
            }
            if (card.cardBonus["Initial Wit"] !== -1) {
                totalStatsGained.Wit! += card.cardBonus["Initial Wit"];
            }

            eventEffectiveness += (card.cardBonus["Event Effectiveness"] !== -1
                ? card.cardBonus["Event Effectiveness"] || 0
                : 0) / 100;
            eventRecovery += (card.cardBonus["Event Recovery"] !== -1
                ? card.cardBonus["Event Recovery"] || 0
                : 0) / 100;
            energyCostReduction += (card.cardBonus["Energy Cost Reduction"] !== -1
                ? card.cardBonus["Energy Cost Reduction"] || 0
                : 0) / 100;
            raceBonus += (card.cardBonus["Race Bonus"] !== -1
                ? card.cardBonus["Race Bonus"] || 0
                : 0) / 100;
            // Flat (Light Hello-type) reduction — same accumulation as the
            // support-card branch; only applies to cards whose unique effect
            // is type 113, so for normal cards this is a no-op.
            if (
                card.cardBonus["Flat Energy Cost Reduction (Friendship Training)"] !== -1
            ) {
                const v = card.cardBonus["Flat Energy Cost Reduction (Friendship Training)"] || 0;
                if (v > flatEnergyCostReduction) flatEnergyCostReduction = v;
            }

        }

        // ----- Energy-based training-turn budget -----
        // Replaces a flat "-3 rest turns" assumption. Each training turn
        // consumes energy (the 7th element of each facility's stat array; e.g.
        // URA Speed −21, Intelligence +5). Decks that train expensive
        // facilities (Stamina/Guts) need more rests and so get fewer training
        // turns; decks heavy on Intelligence (energy-positive) need few or
        // none. Event Recovery (card bonus) boosts per-rest regen; Energy
        // Cost Reduction makes each training cheaper. Both were previously
        // accumulated but never used — they now directly buy more training
        // turns, so recovery/cost-reduction cards get credit.
        const baseTrainingStats = TrainingData.getBaseTrainingStats(scenarioName);
        const facilityEnergyCosts = (["Speed", "Stamina", "Power", "Guts", "Intelligence"] as const).map(
            (n) => baseTrainingStats[n]?.[6] ?? 0,
        );

        // Light Hello (and any future type-113 unique effect) grants a flat
        // energy-cost reduction triggered while the buddy's friendship training
        // together with another bonded card. The effect does not stack and
        // only affects facilities that actually cost energy — i.e. it is
        // applied per facility, **cap floor at 0 for all facilities except
        // Wit (index 4)**, since Wit training already regenerates energy.
        //
        // Activation requires the buddy to have reached friendship-bond; we
        // weight the reduction by the fraction of training turns where that
        // is the case. `turnsToMaxBond` here is computed below and depends
        // only on `Initial Friendship Gauge` / event Bond, so it's safe to
        // compute eagerly.
        let lightHelloBondTurns = 0;
        if (flatEnergyCostReduction > 0) {
            for (const card of this.deck) {
                if (
                    card.cardBonus["Flat Energy Cost Reduction (Friendship Training)"] !== -1 &&
                    (card.cardBonus["Flat Energy Cost Reduction (Friendship Training)"] || 0) > 0
                ) {
                    const bondNeeded = Math.max(
                        80 -
                            (card.cardBonus["Initial Friendship Gauge"] !== -1
                                ? card.cardBonus["Initial Friendship Gauge"] || 0
                                : 0) -
                            (card.eventsStatReward.Bond || 0),
                        0,
                    );
                    lightHelloBondTurns = Math.max(
                        lightHelloBondTurns,
                        Math.ceil(bondNeeded / 7),
                    );
                }
            }
        }
        // Use totalPlayableTurns as a proxy for maxTrainingTurns (the actual
        // value is derived from this budget; small bias, simpler closed form).
        const lightHelloActiveFraction = flatEnergyCostReduction > 0
            ? Math.max(0, (totalPlayableTurns - lightHelloBondTurns) / totalPlayableTurns)
            : 0;
        const effectiveFlatReduction = flatEnergyCostReduction * lightHelloActiveFraction;

        // Gate the flat reduction on co-occurrence: Light Hello's friendship
        // training only triggers when she is at the facility AND at least one
        // OTHER specialty card appears (rainbow). The buddy herself is excluded
        // from the "other" pool — the in-game text reads "together with another
        // bonded card", and folding her into P(>=1 rainbow) double-counts her
        // own appearance and over-credits her own facility (Speed). Wit (index
        // 4) is exempt from the reduction entirely.
        const facilityNames = ["Speed", "Stamina", "Power", "Guts", "Intelligence"] as const;
        // Identify the Light Hello (type-113) buddy so we can exclude her from
        // each facility's "other specialty cards" pool. There can be at most
        // one such buddy in a deck (the unique effect doesn't stack).
        const lightHelloCards = flatEnergyCostReduction > 0
            ? this.deck.filter((card) =>
                card.cardBonus["Flat Energy Cost Reduction (Friendship Training)"] !== -1 &&
                (card.cardBonus["Flat Energy Cost Reduction (Friendship Training)"] || 0) > 0
            )
            : [];
        const lightHelloIndices = new Set(lightHelloCards.map((c) => this.deck.indexOf(c)));

        const probRainbowAppears: number[] = facilityNames.map((fname) => {
            // Include the buddy at this facility in the appearance check: she
            // must appear here for the reduction to trigger.
            const fcardsAll = cardAppearances.filter((ca) => ca.cardType === fname);
            if (fcardsAll.length === 0) return 0;
            const fcardsBuddy = fcardsAll.filter((ca) => lightHelloIndices.has(ca.index));
            if (fcardsBuddy.length === 0) return 0; // buddy not at this facility
            // P(at least one buddy appears).
            let pAnyBuddy = 0;
            {
                // Inclusion-exclusion across multiple buddy cards (rare: deck usually 1).
                let pNoneBuddy = 1.0;
                for (const c of fcardsBuddy) pNoneBuddy *= (1 - c.rainbowSpecialty);
                pAnyBuddy = 1 - pNoneBuddy;
            }
            // P(at least one OTHER specialty card appears) — buddy excluded.
            const fcardsOther = fcardsAll.filter((ca) => !lightHelloIndices.has(ca.index));
            let pAnyOther = 0;
            if (fcardsOther.length > 0) {
                let pNoneOther = 1.0;
                for (const c of fcardsOther) pNoneOther *= (1 - c.rainbowSpecialty);
                pAnyOther = 1 - pNoneOther;
            }
            // Approximation (exact joint is intractable): buddy and other
            // appearances are independent draws of distinct cards, so the joint
            // probability factors. This is exact unless the same physical card
            // is the buddy for two facilities (impossible: one card has one
            // type), so P(buddy AND >=1 other) = pAnyBuddy * pAnyOther.
            return pAnyBuddy * pAnyOther;
        });

        const facilityEnergyWithFlat = facilityEnergyCosts.map((e, t) => {
            if (t === 4) return e; // Wit: exempt (no cost to reduce / "cap except Wit")
            // Only apply the reduction on the fraction of turns where a
            // rainbow specialty card actually co-occurs at this facility.
            const gatedReduction = effectiveFlatReduction * probRainbowAppears[t];
            // `e` is ≤ 0 for energy-cost facilities; the reduction lessens
            // the magnitude of the cost, floored at 0 (training never becomes
            // energy-positive through this effect).
            return Math.min(0, e + gatedReduction);
        });

        let weightedEnergyDelta = 0;
        for (let t = 0; t < 5; t++) {
            weightedEnergyDelta += trainingDistribution[t] * facilityEnergyWithFlat[t];
        }
        const energyCostReductionFraction = Math.min(0.8, energyCostReduction); // cap 80%
        const energyPerTraining = Math.max(0, -weightedEnergyDelta * (1 - energyCostReductionFraction));
        // Event Recovery inflates every rest roll by a flat multiplier; it
        // scales the rest distribution's mean and std together (std scales by
        // the same factor, variance by its square).
        const restEvMult = 1 + Math.min(2, eventRecovery);
        const meanRestRegen = DeckEvaluator.REST_REGEN_MEAN * restEvMult;
        // Closed-form equilibrium training/rest split given a per-rest regen
        // `r` and per-training energy cost `e`:
        //   e·N = ENERGY_START + r·(totalPlayableTurns − N)
        //   → N = (ENERGY_START + r·totalPlayableTurns) / (e + r)
        // Then clamp to [totalPlayableTurns − 30, totalPlayableTurns].
        const computeMaxTrainingTurns = (r: number): number => {
            if (energyPerTraining <= 0.001) return totalPlayableTurns;
            const n = Math.floor(
                (DeckEvaluator.ENERGY_START + (wisdom?.careerEnergy ?? 0) + totalPlayableTurns * r) /
                (energyPerTraining + r),
            );
            return Math.max(Math.min(n, totalPlayableTurns), totalPlayableTurns - 30);
        };
        const maxTrainingTurns = computeMaxTrainingTurns(meanRestRegen);

        // Calculate training turns to bond for each card
        for (const card of this.deck) {
            const bondNeededToFriendship = Math.max(
                80 -
                    (card.cardBonus["Initial Friendship Gauge"] !== -1
                        ? card.cardBonus["Initial Friendship Gauge"] || 0
                        : 0) -
                    (card.eventsStatReward.Bond || 0),
                0,
            );
            card.turnsToMaxBond = Math.ceil(bondNeededToFriendship / 7);
            card.maxFriendshipTurns = maxTrainingTurns - card.turnsToMaxBond;
        }

        // Simulate training at each facility using combinatorics
        const facilityMultipliers = TrainingData.getFacilityMultipliers(scenarioName);
        const trainingsPerLevel = TrainingData.getTrainingsPerFacilityLevel(scenarioName);
        const maxFacilityLevel = TrainingData.getMaxFacilityLevel(scenarioName);
        const moodBonus = 1 + averageMoodBonus / 100;
        const totalGameTurns = maxTrainingTurns + forcedRaces + totalOptionalRaces;

        let index = 0;
        for (const [name, stats] of Object.entries(baseTrainingStats)) {
            const turnsToTrainAtThisFacility = maxTrainingTurns * trainingDistribution[index];
            const coreStats = stats.slice(0, -1); // Exclude energy cost
            const facilityMultiplierValue = facilityMultipliers[name] || 0;

            // Get cards that match this facility type
            const facilityCards = cardAppearances.filter(
                (ca) => ca.cardType === name
            );

            if (facilityCards.length === 0) {
                // No cards at this facility - just base training
                for (let turn = 0; turn < Math.ceil(turnsToTrainAtThisFacility); turn++) {
                    const facilityMultiplier = 1 + Math.min(Math.floor(turn / trainingsPerLevel), maxFacilityLevel) * facilityMultiplierValue;
                    
                    const averageStatsPerTurn = coreStats.map((stat) =>
                        Math.floor(stat * facilityMultiplier * moodBonus)
                    );

                    if (turn === Math.ceil(turnsToTrainAtThisFacility) - 1) {
                        const fraction = turnsToTrainAtThisFacility % 1;
                        if (fraction > 0) {
                            totalStatsGained.Speed += averageStatsPerTurn[0] * fraction;
                            totalStatsGained.Stamina += averageStatsPerTurn[1] * fraction;
                            totalStatsGained.Power += averageStatsPerTurn[2] * fraction;
                            totalStatsGained.Guts += averageStatsPerTurn[3] * fraction;
                            totalStatsGained.Wit! += averageStatsPerTurn[4] * fraction;
                            totalStatsGained["Skill Points"]! += (averageStatsPerTurn[5] || 0) * fraction;
                        }
                    } else {
                        totalStatsGained.Speed += averageStatsPerTurn[0];
                        totalStatsGained.Stamina += averageStatsPerTurn[1];
                        totalStatsGained.Power += averageStatsPerTurn[2];
                        totalStatsGained.Guts += averageStatsPerTurn[3];
                        totalStatsGained.Wit! += averageStatsPerTurn[4];
                        totalStatsGained["Skill Points"]! += averageStatsPerTurn[5] || 0;
                    }
                }
            } else {
                // Use combinatorics approach: generate all possible combinations of cards appearing
                // Generate all non-empty combinations (at least 1 card must appear)
                const allCombinations = this.getCombinations(facilityCards, 1);
                
                
                // Track gains for debug
                const totalTurnGains = [0, 0, 0, 0, 0, 0];
                let totalProbability = 0;

                // Pre-compute probability that NO specialty cards appear at this facility
                let probabilityNoneAppear = 1.0;
                for (const card of facilityCards) {
                    probabilityNoneAppear *= (1 - card.rainbowSpecialty);
                }

                let lastPrintedLevel = -1;

                // For each turn, evaluate all possible combinations
                for (let turn = 0; turn < Math.ceil(turnsToTrainAtThisFacility); turn++) {
                    const facilityMultiplier = 1 + Math.min(Math.floor(turn / trainingsPerLevel), maxFacilityLevel) * facilityMultiplierValue;
                    const currentLevel = Math.min(Math.floor(turn / trainingsPerLevel), maxFacilityLevel);

                    // Baseline (no-card) stats for this turn (TE = 1.0, no cards present)
                    const baseStatsPerTurn = coreStats.map((stat) =>
                        Math.floor(stat * facilityMultiplier * moodBonus)
                    );

                    // Build unified entry list: all card combos + no-card case
                    type Entry = { label: string; gains: number[]; probability: number; totalStats: number; usedProb: number };
                    const allEntries: Entry[] = [];
                    let turnProbSum = 0;

                    for (const combination of allCombinations) {
                        const probability = this.calculateCombinationProbability(combination, facilityCards, name);
                        const primaryCard = combination[0].card;
                        const otherCards = combination.slice(1);
                        const isBonded = turn >= primaryCard.turnsToMaxBond;
                        const gains = this.calculateTrainingGains(
                            coreStats, otherCards, primaryCard, name, isBonded,
                            scenarioName, facilityMultiplier, moodBonus,
                        );
                        turnProbSum += probability;
                        allEntries.push({
                            label: combination.map(c => c.card.cardUma?.name || `Card${c.index}`).join(' + '),
                            gains,
                            probability,
                            totalStats: gains.reduce((a, b) => a + b, 0),
                            usedProb: 0,
                        });
                    }
                    // No-card entry — always last after sort (lowest stats)
                    allEntries.push({
                        label: '(no cards)',
                        gains: [...baseStatsPerTurn, 0],
                        probability: probabilityNoneAppear,
                        totalStats: baseStatsPerTurn.reduce((a, b) => a + b, 0),
                        usedProb: 0,
                    });

                    // Sort best → worst by total stats
                    allEntries.sort((a, b) => b.totalStats - a.totalStats);

                    // Keep top actual-distribution probability mass (turns at facility / all turns incl. races).
                    // Simulates a player only choosing to train here when good combos are present.
                    const targetProb = turnsToTrainAtThisFacility / totalGameTurns;
                    let accumulated = 0;
                    const selectedEntries: { gains: number[]; probability: number }[] = [];
                    for (const entry of allEntries) {
                        if (accumulated >= targetProb) break;
                        const usedProb = Math.min(entry.probability, targetProb - accumulated);
                        selectedEntries.push({ gains: entry.gains, probability: usedProb });
                        entry.usedProb = usedProb;
                        accumulated += usedProb;
                    }

                    // Renormalize selected probabilities to sum to 1
                    const selectedProbSum = selectedEntries.reduce((s, e) => s + e.probability, 0);

                    // Debug table once per level (sorted, with kept marker)
                    // Expected gains from selected (renormalized) entries
                    const expectedGains = [0, 0, 0, 0, 0, 0];
                    // Second moment E[g^2] over the (renormalized) per-turn PMF,
                    // for per-turn variance = E[g^2] - E[g]^2.
                    const expectedGains2 = [0, 0, 0, 0, 0, 0];
                    for (const entry of selectedEntries) {
                        const normProb = selectedProbSum > 0 ? entry.probability / selectedProbSum : 0;
                        for (let i = 0; i < 6; i++) {
                            const g = entry.gains[i] ?? 0;
                            expectedGains[i] += g * normProb;
                            expectedGains2[i] += g * g * normProb;
                        }
                    }

                    if (debug && currentLevel !== lastPrintedLevel) {
                        lastPrintedLevel = currentLevel;
                        console.log(`\n=== Facility: ${name} | Level ${currentLevel + 1}/${maxFacilityLevel + 1} (multiplier: ${facilityMultiplier.toFixed(3)}) | keeping top ${(targetProb * 100).toFixed(1)}% of all-turn prob ===`);
                        const rows = allEntries.map(e => ({
                            cards: (e.usedProb > 0 ? '✓ ' : '✗ ') + e.label,
                            prob: (e.probability * 100).toFixed(1) + '%',
                            used: e.usedProb > 0 ? (e.usedProb * 100).toFixed(1) + '%' : '-',
                            Speed: e.gains[0] ?? 0, Stamina: e.gains[1] ?? 0,
                            Power: e.gains[2] ?? 0, Guts: e.gains[3] ?? 0,
                            Wit: e.gains[4] ?? 0, SP: e.gains[5] ?? 0,
                            total: e.totalStats,
                        }));
                        rows.push({
                            cards: '→ AVERAGE',
                            prob: '-', used: '-',
                            Speed: Math.round(expectedGains[0]), Stamina: Math.round(expectedGains[1]),
                            Power: Math.round(expectedGains[2]), Guts: Math.round(expectedGains[3]),
                            Wit: Math.round(expectedGains[4]), SP: Math.round(expectedGains[5]),
                            total: Math.round(expectedGains.reduce((a, b) => a + b, 0)),
                        });
                        console.table(rows);
                    }

                    // Handle partial turns
                    let turnMultiplier = 1.0;
                    if (turn === Math.ceil(turnsToTrainAtThisFacility) - 1) {
                        const fraction = turnsToTrainAtThisFacility % 1;
                        if (fraction > 0) {
                            turnMultiplier = fraction;
                        }
                    }

                    totalStatsGained.Speed += expectedGains[0] * turnMultiplier;
                    totalStatsGained.Stamina += expectedGains[1] * turnMultiplier;
                    totalStatsGained.Power += expectedGains[2] * turnMultiplier;
                    totalStatsGained.Guts += expectedGains[3] * turnMultiplier;
                    totalStatsGained.Wit! += expectedGains[4] * turnMultiplier;
                    totalStatsGained["Skill Points"]! += expectedGains[5] * turnMultiplier;

                    totalTurnGains[3] += expectedGains[3] * turnMultiplier;

                    // Accumulate career per-stat variance. Per-turn
                    // Var_t(g) = E_t[g^2] - E_t[g]^2; scaling a turn's gains
                    // by `turnMultiplier` scales variance by turnMultiplier^2,
                    // and independent turns sum into the career variance.
                    for (let i = 0; i < 6; i++) {
                        const m = expectedGains[i];
                        const turnVar = Math.max(0, expectedGains2[i] - m * m);
                        careerVariance[i] += turnVar * turnMultiplier * turnMultiplier;
                    }

                    if (turn === 0) {
                        totalProbability = turnProbSum;
                    }
                }
            }

            index++;
        }

        // Add race rewards
        const careerRaces = TrainingData.getRaceCareerRewards(scenarioName);
        const careerRacesFixed = TrainingData.getRaceCareerRewardsFixed(scenarioName);
        // Scenario races run alongside trainee goals. The table contains the
        // career total so end-of-turn races can pay out without costing a turn.
        careerRaces.scenarioRaces?.forEach((reward, i) => {
            totalStatsGained[DeckEvaluator.CAREER_STAT_KEYS[i]]! += reward * (1 + raceBonus);
        });
        const finaleRace = careerRaces.finaleRace || [0, 0, 0, 0, 0, 0];
        const careerRace = careerRaces.careerRace || [0, 0, 0, 0, 0, 0];
        const g1Rewards = careerRaces.G1 || [0, 0, 0, 0, 0, 0];
        const g2or3Rewards = careerRaces.G2or3 || [0, 0, 0, 0, 0, 0];
        const preOPorOPRewards = careerRaces.PreOPorOP || [0, 0, 0, 0, 0, 0];

        // Fixed race rewards (no multiplier)
        const finaleRaceFixed = careerRacesFixed.finaleRace || [0, 0, 0, 0, 0, 0];
        const careerRaceFixed = careerRacesFixed.careerRace || [0, 0, 0, 0, 0, 0];
        const g1RewardsFixed = careerRacesFixed.G1 || [0, 0, 0, 0, 0, 0];
        const g2or3RewardsFixed = careerRacesFixed.G2or3 || [0, 0, 0, 0, 0, 0];
        const preOPorOPRewardsFixed = careerRacesFixed.PreOPorOP || [0, 0, 0, 0, 0, 0];

        // Per-Concert rewards (Grand Live only; zero for URA/MANT/Unity). The
        // scenario's ForcedRaces turn count covers the 5 Concerts for Grand Live
        // (they consume a turn like races), so the per-Concert reward is
        // multiplied by that count. Concerts aren't races — they don't pick up
        // the raceBonus multiplier — so they're applied flat here, mirroring the
        // `Fixed` race-rewards pattern.
        const concertRewards = TrainingData.getConcertRewards(scenarioName);
        if (forcedRaces > 0 && concertRewards.some((v) => v !== 0)) {
            totalStatsGained.Speed += concertRewards[0] * forcedRaces;
            totalStatsGained.Stamina += concertRewards[1] * forcedRaces;
            totalStatsGained.Power += concertRewards[2] * forcedRaces;
            totalStatsGained.Guts += concertRewards[3] * forcedRaces;
            totalStatsGained.Wit! += concertRewards[4] * forcedRaces;
            totalStatsGained["Skill Points"]! += concertRewards[5] * forcedRaces;
        }

        // Always give 8 career race rewards (even if no forced races in scenario)
        totalStatsGained.Speed += finaleRace[0] * 3 + careerRace[0] * 8 * (1 + raceBonus);
        totalStatsGained.Stamina += finaleRace[1] * 3 + careerRace[1] * 8 * (1 + raceBonus);
        totalStatsGained.Power += finaleRace[2] * 3 + careerRace[2] * 8 * (1 + raceBonus);
        totalStatsGained.Guts += finaleRace[3] * 3 + careerRace[3] * 8 * (1 + raceBonus);
        totalStatsGained.Wit! += finaleRace[4] * 3 + careerRace[4] * 8 * (1 + raceBonus);
        totalStatsGained["Skill Points"]! += finaleRace[5] * 3 + careerRace[5] * 8 * (1 + raceBonus);

        // Add G1 race rewards
        totalStatsGained.Speed += optionalRaces.G1 * g1Rewards[0] * (1 + raceBonus);
        totalStatsGained.Stamina += optionalRaces.G1 * g1Rewards[1] * (1 + raceBonus);
        totalStatsGained.Power += optionalRaces.G1 * g1Rewards[2] * (1 + raceBonus);
        totalStatsGained.Guts += optionalRaces.G1 * g1Rewards[3] * (1 + raceBonus);
        totalStatsGained.Wit! += optionalRaces.G1 * g1Rewards[4] * (1 + raceBonus);
        totalStatsGained["Skill Points"]! += optionalRaces.G1 * g1Rewards[5] * (1 + raceBonus);

        // Add G2/G3 race rewards
        totalStatsGained.Speed += optionalRaces.G2or3 * g2or3Rewards[0] * (1 + raceBonus);
        totalStatsGained.Stamina += optionalRaces.G2or3 * g2or3Rewards[1] * (1 + raceBonus);
        totalStatsGained.Power += optionalRaces.G2or3 * g2or3Rewards[2] * (1 + raceBonus);
        totalStatsGained.Guts += optionalRaces.G2or3 * g2or3Rewards[3] * (1 + raceBonus);
        totalStatsGained.Wit! += optionalRaces.G2or3 * g2or3Rewards[4] * (1 + raceBonus);
        totalStatsGained["Skill Points"]! += optionalRaces.G2or3 * g2or3Rewards[5] * (1 + raceBonus);

        // Add PreOP/OP race rewards
        totalStatsGained.Speed += optionalRaces.PreOPorOP * preOPorOPRewards[0] * (1 + raceBonus);
        totalStatsGained.Stamina += optionalRaces.PreOPorOP * preOPorOPRewards[1] * (1 + raceBonus);
        totalStatsGained.Power += optionalRaces.PreOPorOP * preOPorOPRewards[2] * (1 + raceBonus);
        totalStatsGained.Guts += optionalRaces.PreOPorOP * preOPorOPRewards[3] * (1 + raceBonus);
        totalStatsGained.Wit! += optionalRaces.PreOPorOP * preOPorOPRewards[4] * (1 + raceBonus);
        totalStatsGained["Skill Points"]! += optionalRaces.PreOPorOP * preOPorOPRewards[5] * (1 + raceBonus);

        // Add fixed race rewards (no multipliers, flat amounts)
        // Finale races: 3 fixed
        totalStatsGained.Speed += finaleRaceFixed[0] * 3;
        totalStatsGained.Stamina += finaleRaceFixed[1] * 3;
        totalStatsGained.Power += finaleRaceFixed[2] * 3;
        totalStatsGained.Guts += finaleRaceFixed[3] * 3;
        totalStatsGained.Wit! += finaleRaceFixed[4] * 3;
        totalStatsGained["Skill Points"]! += finaleRaceFixed[5] * 3;

        // Career races: 8 fixed
        totalStatsGained.Speed += careerRaceFixed[0] * 8;
        totalStatsGained.Stamina += careerRaceFixed[1] * 8;
        totalStatsGained.Power += careerRaceFixed[2] * 8;
        totalStatsGained.Guts += careerRaceFixed[3] * 8;
        totalStatsGained.Wit! += careerRaceFixed[4] * 8;
        totalStatsGained["Skill Points"]! += careerRaceFixed[5] * 8;

        // G1 races: based on optionalRaces.G1 count
        totalStatsGained.Speed += optionalRaces.G1 * g1RewardsFixed[0];
        totalStatsGained.Stamina += optionalRaces.G1 * g1RewardsFixed[1];
        totalStatsGained.Power += optionalRaces.G1 * g1RewardsFixed[2];
        totalStatsGained.Guts += optionalRaces.G1 * g1RewardsFixed[3];
        totalStatsGained.Wit! += optionalRaces.G1 * g1RewardsFixed[4];
        totalStatsGained["Skill Points"]! += optionalRaces.G1 * g1RewardsFixed[5];

        // G2/G3 races: based on optionalRaces.G2or3 count
        totalStatsGained.Speed += optionalRaces.G2or3 * g2or3RewardsFixed[0];
        totalStatsGained.Stamina += optionalRaces.G2or3 * g2or3RewardsFixed[1];
        totalStatsGained.Power += optionalRaces.G2or3 * g2or3RewardsFixed[2];
        totalStatsGained.Guts += optionalRaces.G2or3 * g2or3RewardsFixed[3];
        totalStatsGained.Wit! += optionalRaces.G2or3 * g2or3RewardsFixed[4];
        totalStatsGained["Skill Points"]! += optionalRaces.G2or3 * g2or3RewardsFixed[5];

        // PreOP/OP races: based on optionalRaces.PreOPorOP count
        totalStatsGained.Speed += optionalRaces.PreOPorOP * preOPorOPRewardsFixed[0];
        totalStatsGained.Stamina += optionalRaces.PreOPorOP * preOPorOPRewardsFixed[1];
        totalStatsGained.Power += optionalRaces.PreOPorOP * preOPorOPRewardsFixed[2];
        totalStatsGained.Guts += optionalRaces.PreOPorOP * preOPorOPRewardsFixed[3];
        totalStatsGained.Wit! += optionalRaces.PreOPorOP * preOPorOPRewardsFixed[4];
        totalStatsGained["Skill Points"]! += optionalRaces.PreOPorOP * preOPorOPRewardsFixed[5];

        // Add scenario bonuses
        const scenarioBonus = TrainingData.getScenarioBonusStats(scenarioName);
        totalStatsGained.Speed += scenarioBonus.Speed || 0;
        totalStatsGained.Stamina += scenarioBonus.Stamina || 0;
        totalStatsGained.Power += scenarioBonus.Power || 0;
        totalStatsGained.Guts += scenarioBonus.Guts || 0;
        totalStatsGained.Wit! += scenarioBonus.Intelligence || 0;
        totalStatsGained["Skill Points"]! += scenarioBonus["Skill Points"] || 0;

        const scenarioDistributedBonus = TrainingData.getScenarioTrainingDistributedBonusStats(scenarioName);
        if (scenarioDistributedBonus > 0) {
            totalStatsGained.Speed += scenarioDistributedBonus * trainingDistribution[0];
            totalStatsGained.Stamina += scenarioDistributedBonus * trainingDistribution[1];
            totalStatsGained.Power += scenarioDistributedBonus * trainingDistribution[2];
            totalStatsGained.Guts += scenarioDistributedBonus * trainingDistribution[3];
            totalStatsGained.Wit! += scenarioDistributedBonus * trainingDistribution[4];
        }

        // Record total race bonus as a percentage (e.g. 0.25 -> 25)
        totalStatsGained["Race Bonus"] = raceBonus * 100;

        // Rest-RNG variance injection.
        //
        // Rest recovery rolls on a discrete distribution (see REST_REGEN_*).
        // Over the career's R rest turns the total recovery is a sum of i.i.d.
        // draws, so its std scales as σ·√R (CLT). The p99 total recovery maps
        // to a higher effective per-rest regen → a higher maxTrainingTurns in
        // the top-1% run. The resulting extra training turns translate to an
        // extra per-stat gain (linear approx: per-turn mean × Δturns), which
        // we fold into careerVariance as a symmetric additive term so the
        // existing CLT band (median ± z·σ) widens to reflect rest luck — a
        // previously-untracked source of run-to-run variation. This is a
        // lower-bound estimate: turns added at the end of training run at max
        // facility level and yield slightly more than the per-turn average
        // used here. Skill Points (idx 5) are included since training turns
        // also grant SP.
        if (energyPerTraining > 0.001 && maxTrainingTurns > 0) {
            const restTurns = Math.max(0, totalPlayableTurns - maxTrainingTurns);
            if (restTurns > 0) {
                const restSigma = Math.sqrt(DeckEvaluator.REST_REGEN_VAR) * restEvMult;
                const p99RestRegen = meanRestRegen + DeckEvaluator.Z_99 * restSigma / Math.sqrt(restTurns);
                const maxTrainingTurnsTop1 = computeMaxTrainingTurns(p99RestRegen);
                const deltaTurns = maxTrainingTurnsTop1 - maxTrainingTurns;
                if (deltaTurns > 0) {
                    for (let i = 0; i < 6; i++) {
                        const key = DeckEvaluator.CAREER_STAT_KEYS[i];
                        const perTurnMean = (totalStatsGained[key] ?? 0) / maxTrainingTurns;
                        const statDelta = perTurnMean * deltaTurns;
                        const sigmaStat = statDelta / DeckEvaluator.Z_99;
                        careerVariance[i] += sigmaStat * sigmaStat;
                    }
                }
            }
        }

        // Publish career per-stat variance for callers (e.g. StatPreviewer to
        // derive a per-stat distribution band). Career variance = combinatorial
        // training spread (per-turn PMF second moments) PLUS the rest-RNG tail
        // term injected above. Flat-averaged sources (scenarioBonusStats,
        // scenarioTrainingDistributedBonusStats, race rewards, megaphone) still
        // contribute zero variance, so the band remains a lower bound on the
        // true tail width — see VARIANCE_MULTIPLIER for a manual fudge factor.
        this.lastVariance = {
            Speed: careerVariance[0],
            Stamina: careerVariance[1],
            Power: careerVariance[2],
            Guts: careerVariance[3],
            Wit: careerVariance[4],
            "Skill Points": careerVariance[5],
        };

        return totalStatsGained;
    }

    public evaluateHints(
        raceTypes: boolean[] = [false, false, false, false],
        runningTypes: boolean[] = [false, false, false, false],
        optionalRaces: {G1: number, G2or3: number, PreOPorOP: number} = {G1: 0, G2or3: 0, PreOPorOP: 0},
        deckStats?: {Speed: number, Stamina: number, Power: number, Guts: number, Wit: number},
        statWeights?: {Speed: number, Stamina: number, Power: number, Guts: number, Wit: number},
        scenarioName: string = "URA",
    ): HintResult {
        const totalHintsGained: HintResult = {
            hint_frequency: 0,
            hints_from_events: 0,
            useful_hints_rate: 0,
            "hints from training": 0,
            total_hints: 0,
            gold_skills: [],
        };
        const allGoldSkills: Array<{ name: string; value: number; multiplier: number; icon_id: number; active: boolean }> = [];
        const seenSkillNames = new Set<string>();

        for (const card of this.deck) {
            const hintForCard = card.evaluateCardHints(raceTypes, runningTypes, optionalRaces, deckStats, statWeights, scenarioName);
            
            // Accumulate numeric properties
            totalHintsGained.hint_frequency += hintForCard.hint_frequency;
            totalHintsGained.hints_from_events += hintForCard.hints_from_events;
            totalHintsGained.useful_hints_rate += hintForCard.useful_hints_rate;
            totalHintsGained["hints from training"] += hintForCard["hints from training"];
            totalHintsGained.total_hints += hintForCard.total_hints;
            
            // Accumulate gold skills, but only add if not already seen (avoid duplicates from multiple cards)
            for (const skill of hintForCard.gold_skills) {
                if (!seenSkillNames.has(skill.name)) {
                    seenSkillNames.add(skill.name);
                    allGoldSkills.push(skill);
                }
            }
        }

        if (this.deck.length > 0) {
            totalHintsGained.hint_frequency /= this.deck.length;
            totalHintsGained.useful_hints_rate /= this.deck.length;
        }

        totalHintsGained.gold_skills = allGoldSkills;

        return totalHintsGained;
    }
}
