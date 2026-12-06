// EN facility values, caps and race payouts: https://gametora.com/umamusume/grand-masters
// Estimate the Insight Tree between resets. Four fragments and two crystals
// worth 2.5 each, spread across the five stats and SP, give +1.5 per eligible gain.
const insightPerStat = (4 + 2 * 2.5) / 6;
const averageTrainingBonus = 3 * 0.06; // Average permanent bonus from the three goddesses.
const averageEnergyDiscount = 0.10;

function trainingWithInsight(stats: number[], energy: number): number[] {
    const gains = stats.map(stat => stat > 0 ? (stat + insightPerStat) * (1 + averageTrainingBonus) : 0);
    return [...gains, energy < 0 ? energy * (1 - averageEnergyDiscount) : energy];
}

export const grandmasters = {
    name: "Grandmasters: Legacies Immortal",
    training: {
        Speed:        trainingWithInsight([10, 0, 3, 0, 0, 5], -19),
        Stamina:      trainingWithInsight([0, 8, 0, 6, 0, 5], -20),
        Power:        trainingWithInsight([0, 4, 9, 0, 0, 5], -20),
        Guts:         trainingWithInsight([2, 0, 3, 9, 0, 5], -20),
        Intelligence: trainingWithInsight([2, 0, 0, 0, 8, 5], 5),
    },
    facilityMultipliers: { Speed: 1/10, Stamina: 1/8, Power: 1/9, Guts: 1/9, Intelligence: 1/8 },
    // Approximate facility points from training, matching fragments and year-end wins.
    trainingsPerFacilityLevel: 3,
    maxFacilityLevel: 4,
    baselineTrainingWeight: 0.2,
    maxStats: { Speed: 1500, Stamina: 1400, Power: 1500, Guts: 1300, Intelligence: 1300 },
    // Eight estimated trainee goals plus the Grandmasters finale. The three
    // December races take place after the player's action and cost no extra turn.
    ForcedRaces: 9,
    DefaultOptional: [0, 0, 0],
    raceCareerRewards: {
        // Combined first-place payouts for Growth Race, WBC, SWBC and Grandmasters.
        scenarioRaces: [65, 65, 65, 65, 65, 260],
        careerRace: [3, 3, 3, 3, 3, 45],
        G1: [2, 2, 2, 2, 2, 45],
        G2or3: [1.5, 1.5, 1.5, 1.5, 1.5, 30],
        PreOPorOP: [1, 1, 1, 1, 1, 15],
    },
    raceCareerRewardsFixed: {},
    // Estimate Byerley's year-end rewards at all three thresholds:
    // six +10 rolls spread uniformly over five stats. Darley's SP is paid once below.
    scenarioBonusStats: { Speed: 12, Stamina: 12, Power: 12, Guts: 12, Intelligence: 12, "Skill Points": 20 + 30 + 45 },
    scenarioTrainingDistributedBonusStats: 0,
    wisdom: {
        // Three Darley activations, with 40 of each 50 energy usable before the cap.
        careerEnergy: 3 * 40,
        hintFrequencyBonus: 20, // Godolphin, in card bonus percentage points.
        eventEffectiveness: 0.10, // Byerley, as a fraction of support event rewards.
    },
};
