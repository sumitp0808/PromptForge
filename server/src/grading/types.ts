export type GradeResult = { score: number; reason: string };

export type Grader<Expected> = (output: string, expected: Expected) => GradeResult;
