// @vitest-environment jsdom
import { describe, it, expect, vi } from 'vitest';
import { act, render, screen, fireEvent, waitFor } from '@testing-library/react';
import { ObjectivesEditor } from './ObjectivesEditor';

const sampleObjectives = [
  { title: 'Reduce downtime', description: 'Aim for 99.9% uptime', priority: 'high' as const },
  { title: 'Improve security', priority: 'medium' as const },
  { title: 'Low priority task', priority: 'low' as const },
];

describe('ObjectivesEditor', () => {
  it('should render objectives list', () => {
    render(<ObjectivesEditor objectives={sampleObjectives} onChange={vi.fn()} />);
    expect(screen.getByText('Reduce downtime')).toBeInTheDocument();
    expect(screen.getByText('Improve security')).toBeInTheDocument();
    expect(screen.getByText('(3)')).toBeInTheDocument();
  });

  it('should show empty state when no objectives', () => {
    render(<ObjectivesEditor objectives={[]} onChange={vi.fn()} />);
    expect(screen.getByText(/No objectives defined/)).toBeInTheDocument();
    expect(screen.getByText('(0)')).toBeInTheDocument();
  });

  it('should render priority badges', () => {
    render(<ObjectivesEditor objectives={sampleObjectives} onChange={vi.fn()} />);
    expect(screen.getByText('high')).toBeInTheDocument();
    expect(screen.getByText('medium')).toBeInTheDocument();
    expect(screen.getByText('low')).toBeInTheDocument();
  });

  it('should show description when present', () => {
    render(<ObjectivesEditor objectives={sampleObjectives} onChange={vi.fn()} />);
    expect(screen.getByText('Aim for 99.9% uptime')).toBeInTheDocument();
  });

  it('should save a new objective only when it is done and has a title', async () => {
    const onChange = vi.fn().mockResolvedValue(undefined);
    render(<ObjectivesEditor objectives={sampleObjectives} onChange={onChange} />);

    fireEvent.click(screen.getByText('Add'));
    expect(screen.getByText('Done')).toBeDisabled();
    fireEvent.change(screen.getByPlaceholderText('Objective title'), {
      target: { value: ' Hire a second reviewer ' },
    });
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('Done'));
    await waitFor(() => {
      expect(screen.queryByText('Done')).not.toBeInTheDocument();
    });
    expect(onChange.mock.calls).toEqual([
      [
        [
          ...sampleObjectives,
          { title: 'Hire a second reviewer', description: '', priority: 'medium' },
        ],
      ],
    ]);
  });

  it('should drop a new objective on Cancel without saving', () => {
    const onChange = vi.fn();
    render(<ObjectivesEditor objectives={[]} onChange={onChange} />);
    fireEvent.click(screen.getByText('Add'));
    fireEvent.click(screen.getByText('Cancel'));
    expect(screen.getByText(/No objectives defined/)).toBeInTheDocument();
    expect(onChange).not.toHaveBeenCalled();
  });

  it('should enter editing mode when clicking an objective', () => {
    render(<ObjectivesEditor objectives={sampleObjectives} onChange={vi.fn()} />);

    fireEvent.click(screen.getByText('Reduce downtime'));
    // Should now show input fields
    expect(screen.getByPlaceholderText('Objective title')).toBeInTheDocument();
    expect(screen.getByText('Done')).toBeInTheDocument();
  });

  it('should save every edited field at once', async () => {
    const onChange = vi.fn().mockResolvedValue(undefined);
    render(<ObjectivesEditor objectives={sampleObjectives} onChange={onChange} />);
    fireEvent.click(screen.getByText('Reduce downtime'));

    fireEvent.change(screen.getByPlaceholderText('Objective title'), {
      target: { value: 'New title' },
    });
    fireEvent.change(screen.getByDisplayValue('High'), { target: { value: 'low' } });
    fireEvent.change(screen.getByPlaceholderText('Description (optional)'), {
      target: { value: 'Updated desc' },
    });
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('Done'));
    await waitFor(() => {
      expect(screen.queryByText('Done')).not.toBeInTheDocument();
    });
    expect(onChange.mock.calls).toEqual([
      [
        [
          { title: 'New title', description: 'Updated desc', priority: 'low' },
          ...sampleObjectives.slice(1),
        ],
      ],
    ]);
  });

  it('should keep what was typed and show the message when saving fails', async () => {
    const onChange = vi.fn().mockRejectedValue(new Error('Database not available'));
    render(<ObjectivesEditor objectives={sampleObjectives} onChange={onChange} />);
    fireEvent.click(screen.getByText('Reduce downtime'));
    const input = screen.getByPlaceholderText('Objective title');
    fireEvent.change(input, { target: { value: 'New title' } });
    fireEvent.click(screen.getByText('Done'));
    expect(await screen.findByRole('alert')).toHaveTextContent('Database not available');
    expect(input).toHaveValue('New title');
  });

  it('should call onChange when deleting an objective', async () => {
    const onChange = vi.fn().mockResolvedValue(undefined);
    render(<ObjectivesEditor objectives={sampleObjectives} onChange={onChange} />);

    // Click delete button (in view mode via stopPropagation)
    const deleteButtons = screen.getAllByTitle('Delete objective');
    await act(async () => {
      fireEvent.click(deleteButtons[0]);
    });

    expect(onChange).toHaveBeenCalledWith(
      expect.not.arrayContaining([expect.objectContaining({ title: 'Reduce downtime' })])
    );
  });

  it('should show (untitled) for objectives without title', () => {
    const objs = [{ title: '', priority: 'medium' as const }];
    render(<ObjectivesEditor objectives={objs} onChange={vi.fn()} />);
    expect(screen.getByText('(untitled)')).toBeInTheDocument();
  });

  it('should handle delete while editing', async () => {
    const onChange = vi.fn().mockResolvedValue(undefined);
    render(<ObjectivesEditor objectives={sampleObjectives} onChange={onChange} />);

    // Enter edit mode on first item
    fireEvent.click(screen.getByText('Reduce downtime'));

    // Delete the item being edited
    const deleteButtons = screen.getAllByTitle('Delete objective');
    await act(async () => {
      fireEvent.click(deleteButtons[0]);
    });

    expect(onChange).toHaveBeenCalled();
  });

  it('deletes one objective at a time, so that none comes back', async () => {
    let saved = () => {};
    const onChange = vi.fn(() => new Promise<void>((resolve) => (saved = resolve)));
    render(<ObjectivesEditor objectives={sampleObjectives} onChange={onChange} />);

    fireEvent.click(screen.getAllByTitle('Delete objective')[0]);
    // The list still holds the first one: this would save it again
    fireEvent.click(screen.getAllByTitle('Delete objective')[1]);
    expect(onChange.mock.calls).toEqual([[sampleObjectives.slice(1)]]);

    await act(async () => {
      saved();
    });
    fireEvent.click(screen.getAllByTitle('Delete objective')[1]);
    expect(onChange).toHaveBeenCalledTimes(2);
  });

  it('keeps the open objective: no other one can be deleted meanwhile', () => {
    const onChange = vi.fn().mockResolvedValue(undefined);
    render(<ObjectivesEditor objectives={sampleObjectives} onChange={onChange} />);
    fireEvent.click(screen.getByText('Add'));
    const input = screen.getByPlaceholderText('Objective title');
    fireEvent.change(input, { target: { value: 'New goal' } });
    fireEvent.click(screen.getAllByTitle('Delete objective')[0]);
    expect(onChange).not.toHaveBeenCalled();
    expect(input).toHaveValue('New goal');
  });
});
