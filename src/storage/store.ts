import { type Clock, systemClock } from '../util/time.js';
import { ProjectPlanRepository } from './project-plan-repository.js';
import { ChatRepository } from './chat-repository.js';
import { immediate, openDatabase, type DB, type OpenOptions } from './database.js';
import { EventRepository } from './event-repository.js';
import { OperatorActionRepository } from './operator-action-repository.js';
import { ReviewRepository } from './review-repository.js';
import { AutomationRepository } from './automation-repository.js';
import { OperationsRepository } from './operations-repository.js';
import { ResumeRepository } from './resume-repository.js';
import { RunRepository } from './run-repository.js';
import { ProjectRepository, TaskRepository } from './task-repository.js';
import { VerificationRepository } from './verification-repository.js';

/** One SQLite connection plus the repositories that share it. */
export class Store {
  readonly projects: ProjectRepository;
  readonly tasks: TaskRepository;
  readonly runs: RunRepository;
  readonly events: EventRepository;
  readonly actions: OperatorActionRepository;
  readonly reviews: ReviewRepository;
  readonly automation: AutomationRepository;
  readonly operations: OperationsRepository;
  readonly resumes: ResumeRepository;
  readonly verifications: VerificationRepository;
  readonly chat: ChatRepository;
  readonly projectPlans: ProjectPlanRepository;

  constructor(
    readonly db: DB,
    clock: Clock = systemClock,
  ) {
    this.projects = new ProjectRepository(db, clock);
    this.tasks = new TaskRepository(db, clock);
    this.events = new EventRepository(db, clock);
    this.runs = new RunRepository(db, this.events, clock);
    this.actions = new OperatorActionRepository(db, clock);
    this.reviews = new ReviewRepository(db, clock);
    this.automation = new AutomationRepository(db, clock);
    this.operations = new OperationsRepository(db, clock);
    this.resumes = new ResumeRepository(db, clock);
    this.verifications = new VerificationRepository(db, clock);
    this.chat = new ChatRepository(db, clock);
    this.projectPlans = new ProjectPlanRepository(db, clock);
  }

  static open(dbPath: string, options: OpenOptions & { clock?: Clock } = {}): Store {
    return new Store(openDatabase(dbPath, options), options.clock);
  }

  /** Atomic unit of work across repositories. */
  transaction<T>(fn: () => T): T {
    return immediate(this.db, fn);
  }

  close(): void {
    if (this.db.open) this.db.close();
  }
}
