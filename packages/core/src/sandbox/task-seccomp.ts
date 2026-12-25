/**
 * The system call filter of the Landlock sandbox.
 *
 * Landlock decides which files a task may open. It does not cover what is refused here:
 * Unix sockets, which lead to services such as Docker or a password store that act for the user,
 * the permissions, owner and times of any file, the key store of the kernel, and other processes.
 *
 * The result is a program for the kernel (classic BPF, `struct sock_filter`), which
 * `setpriv --seccomp-filter` loads.
 */

interface Architecture {
  /** AUDIT_ARCH_* of the kernel. */
  audit: number;
  socket: number;
  socketpair: number;
  denied: number[];
  /** Calls that reach other processes, or that leave the process group of the task. */
  processes: number[];
}

const ARCHITECTURES: Partial<Record<NodeJS.Architecture, Architecture>> = {
  x64: {
    audit: 0xc000003e,
    socket: 41,
    socketpair: 53,
    denied: [
      ...[90, 268, 452], // chmod, fchmodat, fchmodat2
      ...[92, 94, 260], // chown, lchown, fchownat
      ...[132, 235, 261, 280], // utime, utimes, futimesat, utimensat
      ...[188, 189, 463, 197, 198, 466], // setxattr, l-, -at, removexattr, l-, -at
      ...[248, 249, 250], // add_key, request_key, keyctl
      425, // io_uring_setup: a ring makes system calls that no filter sees
    ],
    // kill, tkill, tgkill, rt_sigqueueinfo, rt_tgsigqueueinfo, pidfd_send_signal, setsid, setpgid
    processes: [62, 200, 234, 129, 297, 424, 112, 109],
  },
  arm64: {
    audit: 0xc00000b7,
    socket: 198,
    socketpair: 199,
    // The same calls; this architecture has only the "at" form of the first three kinds
    denied: [53, 452, 54, 88, 5, 6, 463, 14, 15, 466, 217, 218, 219, 425],
    processes: [129, 130, 131, 138, 240, 424, 157, 154],
  },
};

const AF_UNIX = 1;
const SOCK_STREAM = 1;
const SOCK_TYPE_MASK = 0xf;
/** Added to the number of a call that uses the x32 interface, which has the audit value of x64. */
const X32_BIT = 0x40000000;

/** Offsets in the data that the kernel gives to a filter. */
const NUMBER = 0;
const ARCHITECTURE = 4;
const argument = (n: number) => 16 + 8 * n;

/** One `struct sock_filter`; the last two say how many instructions a jump skips. */
const instruction = (code: number, k: number, ifTrue = 0, ifFalse = 0) => {
  const bytes = Buffer.alloc(8);
  bytes.writeUInt16LE(code, 0);
  bytes.writeUInt8(ifTrue, 2);
  bytes.writeUInt8(ifFalse, 3);
  bytes.writeUInt32LE(k, 4);
  return bytes;
};
const load = (offset: number) => instruction(0x20, offset);
const and = (mask: number) => instruction(0x54, mask);
const skipIfEqual = (value: number, skip: number) => instruction(0x15, value, skip, 0);
const skipUnlessEqual = (value: number, skip: number) => instruction(0x15, value, 0, skip);
const skipIfBelow = (value: number, skip: number) => instruction(0x35, value, 0, skip);
const ALLOW = instruction(0x06, 0x7fff0000);
const KILL = instruction(0x06, 0x80000000);
/** EACCES, which is also the answer of Landlock. */
const DENY = instruction(0x06, 0x00050000 | 13);

export interface TaskFilterOptions {
  /** Without it the task gets no socket at all. */
  network: boolean;
  /** The task has a process namespace of its own, in which it sees only itself. */
  ownProcesses: boolean;
}

/** The filter for this machine, or null when its system call numbers are not known here. */
export function buildTaskFilter(opts: TaskFilterOptions): Buffer | null {
  const arch = ARCHITECTURES[process.arch];
  if (!arch) return null;
  const denied = [...arch.denied, ...(opts.ownProcesses ? [] : arch.processes)];
  return Buffer.concat([
    load(ARCHITECTURE),
    skipIfEqual(arch.audit, 1),
    KILL,
    load(NUMBER),
    skipIfBelow(X32_BIT, 1),
    KILL,
    ...denied.flatMap((number) => [skipUnlessEqual(number, 1), DENY]),
    ...(opts.network
      ? [
          skipUnlessEqual(arch.socket, 4),
          load(argument(0)),
          skipUnlessEqual(AF_UNIX, 1),
          DENY,
          ALLOW,
        ]
      : [skipUnlessEqual(arch.socket, 1), DENY]),
    // Node.js connects a child process with a pair of stream sockets. One of datagram sockets
    // could still send to any address.
    skipUnlessEqual(arch.socketpair, 5),
    load(argument(1)),
    and(SOCK_TYPE_MASK),
    skipUnlessEqual(SOCK_STREAM, 1),
    ALLOW,
    DENY,
    ALLOW,
  ]);
}
