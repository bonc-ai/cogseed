import {
  personalBotThreadContinuationContract,
  personalBotThreadContinuationStatusContract,
  type PersonalBotThreadContinuationInput,
  type PersonalBotThreadContinuationResult,
} from '../../../shared/personal-bot-thread-contract';
import { invokeContract } from './bridge';

export async function continuePersonalTask(payload: PersonalBotThreadContinuationInput) {
  return invokeContract(personalBotThreadContinuationContract, payload) as Promise<PersonalBotThreadContinuationResult>;
}

export async function readPersonalTaskContinuation(payload: PersonalBotThreadContinuationInput) {
  return invokeContract(personalBotThreadContinuationStatusContract, payload) as Promise<PersonalBotThreadContinuationResult>;
}
