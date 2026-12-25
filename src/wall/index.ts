import { theStage } from "../stage/StageHost";
import { programs } from "./sheet";

export { SeeAll } from "./SeeAll";
export const prepare = () => theStage()?.compile(programs);
